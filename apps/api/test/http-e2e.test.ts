import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PullResponseSchema, PushResponseSchema } from "@syncer/shared";
import { sha256Hex } from "../src/auth";
import postgres from "postgres";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import app from "../src/index";

const DATABASE_URL = process.env.TEST_DATABASE_URL;

const email = crypto.randomUUID() + "@example.org";
const old = { userId: crypto.randomUUID(), deviceId: crypto.randomUUID(), deviceToken: "old-token",
  userToken: "old-dashboard", entityId: crypto.randomUUID() };
let raw: ReturnType<typeof postgres>;
const bindings = { localDevelopment: true, DATABASE_URL: DATABASE_URL ?? "" };

function fetchApp(path: string, init: RequestInit = {}): Promise<Response> {
  return app.fetch(new Request(`http://localhost:8787${path}`, init), bindings);
}

interface Session {
  userId: string;
  userToken: string;
}

interface Device {
  deviceId: string;
  deviceToken: string;
}

async function registerUser(email: string): Promise<Session> {
  const response = await fetchApp("/auth/dev/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email }),
  });
  expect(response.status).toBe(201);
  return (await response.json()) as Session;
}

async function registerDevice(session: Session, name: string): Promise<Device> {
  const response = await fetchApp("/devices", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${session.userToken}`,
      "x-user-id": session.userId,
    },
    body: JSON.stringify({ name, platform: "chromium" }),
  });
  expect(response.status).toBe(201);
  return (await response.json()) as Device;
}

function deviceHeaders(session: Session, device: Device): Record<string, string> {
  return {
    "content-type": "application/json",
    authorization: `Bearer ${device.deviceToken}`,
    "x-user-id": session.userId,
    "x-device-id": device.deviceId,
  };
}

function op(partial: Record<string, unknown>): unknown {
  return {
    operationId: crypto.randomUUID(),
    timestamp: Date.now(),
    ...partial,
  };
}

describe.skipIf(!DATABASE_URL)("api http e2e", () => {
  beforeAll(async () => {
    raw = postgres(DATABASE_URL!, { max: 1 });
    await raw`DROP SCHEMA IF EXISTS public CASCADE`;
    await raw`CREATE SCHEMA public`;
    const dir = join(import.meta.dir, "../../..", "packages/db/drizzle");
    const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
    for (const file of files) {
      if (file === "0002_bookmark_libraries.sql") {
        await raw`INSERT INTO users(id,email,auth_token_hash)
          VALUES (${old.userId},${email},${await sha256Hex(old.userToken)})`;
        await raw`INSERT INTO devices(id,user_id,name,platform,token_hash)
          VALUES (${old.deviceId},${old.userId},'Old','chromium',${"paired:" + await sha256Hex(old.deviceToken)})`;
        await raw`INSERT INTO bookmarks(id,user_id,kind,title,root_id,deleted_at)
          VALUES (${old.entityId},${old.userId},'folder','Archived','toolbar',now())`;
        await raw`INSERT INTO bookmarks(id,user_id,kind,title,root_id)
          VALUES (gen_random_uuid(),${old.userId},'folder','Legacy live','toolbar')`;
        await raw`INSERT INTO tab_snapshots(device_id,tabs)
          VALUES (${old.deviceId},'[{"title":"Old","url":"https://example.org/old"}]')`;
        await raw`INSERT INTO sync_operations(operation_id,user_id,device_id,entity_id,type,payload,client_timestamp)
          VALUES (gen_random_uuid(),${old.userId},${old.deviceId},${old.entityId},'DELETE','{}',1)`;
        await raw`INSERT INTO sync_cursors(device_id,last_seq) VALUES (${old.deviceId},1)`;
      }
      for (const statement of readFileSync(join(dir, file), "utf8").split("--> statement-breakpoint")) {
        await raw.unsafe(statement.trim());
      }
    }
  });

  afterAll(async () => {
    if (raw) await raw.end();
  });

  test("two devices synchronize create/update/move/delete through the protocol", async () => {
    const session = await registerUser(`e2e-${Date.now()}@example.com`);
    const browser1 = await registerDevice(session, "browser-1");
    const browser2 = await registerDevice(session, "browser-2");

    // --- device 1 creates folder + bookmark, renames bookmark ---
    const folderId = crypto.randomUUID();
    const bmId = crypto.randomUUID();
    const ts = Date.now();

    const push1 = await fetchApp("/sync/push", {
      method: "POST",
      headers: deviceHeaders(session, browser1),
      body: JSON.stringify({
        operations: [
          op({ userId: session.userId, deviceId: browser1.deviceId, entityId: folderId, type: "CREATE",
            payload: { kind: "folder", parentId: "toolbar", title: "Work", position: 0 } }),
          op({ userId: session.userId, deviceId: browser1.deviceId, entityId: bmId, type: "CREATE",
            payload: { kind: "bookmark", parentId: folderId, title: "Docs", url: "https://docs.example.com", position: 0 } }),
          op({ userId: session.userId, deviceId: browser1.deviceId, entityId: bmId, type: "UPDATE",
            payload: { title: "Documentation" } }),
        ],
      }),
    });
    expect(push1.status).toBe(200);
    const push1Body = (await push1.json()) as { results: Array<{ status: string }> };
    expect(push1Body.results.map((r) => r.status)).toEqual(["applied", "applied", "applied"]);

    // --- idempotent retry of the same operation ---
    const firstPull = await fetchApp("/sync/pull?cursor=0&limit=1", {
      headers: deviceHeaders(session, browser2),
    });
    const firstPullBody = (await firstPull.json()) as { operations: Array<{ operationId: string }> };
    const firstOpId = firstPullBody.operations[0]!.operationId;
    const retry = await fetchApp("/sync/push", {
      method: "POST",
      headers: deviceHeaders(session, browser1),
      body: JSON.stringify({
        operations: [{
          operationId: firstOpId,
          userId: session.userId,
          deviceId: browser1.deviceId,
          entityId: folderId,
          type: "CREATE",
          payload: { kind: "folder", parentId: "toolbar", title: "Work", position: 0 },
          timestamp: ts,
        }],
      }),
    });
    expect(((await retry.json()) as { results: Array<{ status: string }> }).results[0]?.status).toBe("duplicate");

    // --- device 2 pulls and sees both operations in order ---
    const pull = await fetchApp("/sync/pull?cursor=0&limit=100", {
      headers: deviceHeaders(session, browser2),
    });
    const pullBody = (await pull.json()) as {
      operations: Array<{ type: string; payload: Record<string, unknown> }>;
      cursor: number;
      hasMore: boolean;
    };
    expect(pullBody.operations.map((o) => o.type)).toEqual(["CREATE", "CREATE", "UPDATE"]);
    expect(pullBody.hasMore).toBe(false);

    // --- device 2 moves the bookmark out of the folder; device 1 sees it ---
    await fetchApp("/sync/push", {
      method: "POST",
      headers: deviceHeaders(session, browser2),
      body: JSON.stringify({
        operations: [op({ userId: session.userId, deviceId: browser2.deviceId, entityId: bmId, type: "MOVE",
          payload: { parentId: "menu", position: 0 } })],
      }),
    });

    const pull2 = await fetchApp(`/sync/pull?cursor=${pullBody.cursor}&limit=100`, {
      headers: deviceHeaders(session, browser1),
    });
    const pull2Body = (await pull2.json()) as { operations: Array<{ type: string; entityId: string }> };
    expect(pull2Body.operations.map((o) => o.type)).toEqual(["MOVE"]);
    expect(pull2Body.operations[0]?.entityId).toBe(bmId);

    // --- delete the folder; cascade must not resurrect via later UPDATE ---
    await fetchApp("/sync/push", {
      method: "POST",
      headers: deviceHeaders(session, browser2),
      body: JSON.stringify({
        operations: [
          op({ userId: session.userId, deviceId: browser2.deviceId, entityId: folderId, type: "DELETE", payload: {} }),
          op({ userId: session.userId, deviceId: browser2.deviceId, entityId: folderId, type: "UPDATE",
            payload: { title: "zombie" } }),
        ],
      }),
    });

    const treeResponse = await fetchApp("/bookmarks/tree?library=chromium", {
      headers: { authorization: `Bearer ${session.userToken}` },
    });
    const tree = (await treeResponse.json()) as {
      roots: Array<{ id: string; children: Array<{ id: string; title: string }> }>;
    };
    const toolbar = tree.roots.find((r) => r.id === "toolbar");
    expect(toolbar?.children.some((c) => c.id === folderId && c.title === "Work")).toBe(false);
    const menu = tree.roots.find((r) => r.id === "menu");
    expect(menu?.children.some((c) => c.id === bmId && c.title === "Documentation")).toBe(true);
  });

  test("rejects cross-identity operations and foreign entities", async () => {
    const owner = await registerUser(`owner-${Date.now()}@example.com`);
    const attacker = await registerUser(`attacker-${Date.now()}@example.com`);
    const ownerDevice = await registerDevice(owner, "owner-device");
    const attackerDevice = await registerDevice(attacker, "attacker-device");

    // attacker claims to be the owner's device
    const badIdentity = await fetchApp("/sync/push", {
      method: "POST",
      headers: deviceHeaders(attacker, attackerDevice),
      body: JSON.stringify({
        operations: [op({ userId: owner.userId, deviceId: ownerDevice.deviceId, entityId: crypto.randomUUID(),
          type: "DELETE", payload: {} })],
      }),
    });
    expect(((await badIdentity.json()) as { results: Array<{ reason?: string }> }).results[0]?.reason)
      .toBe("identity-mismatch");

    // valid identity but foreign entity id
    const entityId = crypto.randomUUID();
    await fetchApp("/sync/push", {
      method: "POST",
      headers: deviceHeaders(owner, ownerDevice),
      body: JSON.stringify({
        operations: [op({ userId: owner.userId, deviceId: ownerDevice.deviceId, entityId, type: "CREATE",
          payload: { kind: "bookmark", parentId: "other", title: "secret", url: "https://x.example.com", position: 0 } })],
      }),
    });
    const steal = await fetchApp("/sync/push", {
      method: "POST",
      headers: deviceHeaders(attacker, attackerDevice),
      body: JSON.stringify({
        operations: [op({ userId: attacker.userId, deviceId: attackerDevice.deviceId, entityId, type: "UPDATE",
          payload: { title: "hacked" } })],
      }),
    });
    expect(((await steal.json()) as { results: Array<{ reason?: string }> }).results[0]?.reason)
      .toBe("entity-owned-by-other");
  });

  test("device token from another account is rejected", async () => {
    const a = await registerUser(`tok-a-${Date.now()}@example.com`);
    const b = await registerDevice(await registerUser(`tok-b-${Date.now()}@example.com`), "b-device");

    const response = await fetchApp("/devices", {
      headers: {
        authorization: `Bearer ${b.deviceToken}`,
        "x-user-id": a.userId,
      },
    });
    expect(response.status).toBe(401);
  });

  test("malformed operations are rejected with 400", async () => {
    const session = await registerUser(`bad-${Date.now()}@example.com`);
    const device = await registerDevice(session, "d");
    const response = await fetchApp("/sync/push", {
      method: "POST",
      headers: deviceHeaders(session, device),
      body: JSON.stringify({
        operations: [op({ userId: session.userId, deviceId: device.deviceId, entityId: crypto.randomUUID(),
          type: "CREATE", payload: { kind: "bookmark", parentId: "toolbar", title: "no url", position: 0 } })],
      }),
    });
    expect(response.status).toBe(400);
  });

  test("only the operator or a paired device can issue single-use, expiring invitations", async () => {
    const email = `personal-${crypto.randomUUID()}@example.org`;
    const legacy = await registerUser(email);
    const oldDevice = await registerDevice(legacy, "legacy");
    const secret = crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", "");
    const production = { DATABASE_URL: DATABASE_URL!, PERSONAL_EMAIL: email, BOOTSTRAP_SECRET: secret };
    function request(path: string, headers: Record<string, string>, body = {}) {
      return app.fetch(new Request("https://sync.example.org" + path, {
        method: path.startsWith("/sync/pull") ? "GET" : "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "pair-test", ...headers },
        body: path.startsWith("/sync/pull") ? undefined : JSON.stringify(body),
      }), production);
    }
    const pair = (code: string) => request("/auth/pair", {}, { code, name: "test", platform: "firefox" });
    const bootstrap = () => request("/auth/bootstrap", { authorization: "Bearer " + secret });
    expect((await request("/auth/bootstrap", { authorization: "Bearer wrong" })).status).toBe(401);
    expect((await request("/sync/pull", deviceHeaders(legacy, oldDevice))).status).toBe(401);
    const first = await bootstrap();
    expect(first.status).toBe(201);
    expect(first.headers.get("cache-control")).toBe("no-store");
    const { code } = await first.json() as { code: string };
    const attempts = await Promise.all([pair(code), pair(code)]);
    expect(attempts.map(r => r.status).sort()).toEqual([201, 401]);
    const a = await attempts.find(r => r.ok)!.json() as Device & { userId: string };
    expect(a.userId).toBe(legacy.userId);
    expect(a).not.toHaveProperty("userToken");
    const trusted = deviceHeaders(legacy, a);
    expect((await request("/auth/invite", { ...trusted, "x-user-id": crypto.randomUUID() })).status).toBe(401);
    const invitation = await request("/auth/invite", trusted);
    expect(invitation.status).toBe(201);
    const next = await invitation.json() as { code: string };
    const b = await (await pair(next.code)).json() as Device & { userId: string };
    expect(b.userId).toBe(a.userId);
    expect(b.deviceId).not.toBe(a.deviceId);
    expect((await request("/sync/pull", trusted)).status).toBe(200);
    expect((await request("/sync/pull", deviceHeaders(legacy, b))).status).toBe(200);
    expect((await request("/sync/pull", { ...trusted, "x-device-id": b.deviceId })).status).toBe(401);
    const expired = await (await bootstrap()).json() as { code: string };
    await raw`UPDATE devices SET created_at = now() - interval '6 minutes'
      WHERE user_id = ${a.userId} AND token_hash LIKE 'invite:%'`;
    expect((await pair(expired.code)).status).toBe(401);
    const stored = await raw`SELECT token_hash FROM devices WHERE user_id = ${a.userId}`;
    for (const value of [secret, expired.code, code, next.code, a.deviceToken, b.deviceToken]) {
      expect(JSON.stringify(stored)).not.toContain(value);
    }
    expect((await fetchApp("/auth/dev/register", {
      method: "POST", body: JSON.stringify({ email }),
    })).status).toBe(409);
    expect((await fetchApp("/devices", { headers: { authorization: "Bearer " + legacy.userToken } })).status).toBe(200);
  });

  test("migration preserves mixed history and blocks old bookmark credentials", async () => {
    const [row] = await raw`SELECT b.title, b.library, b.deleted_at IS NOT NULL AS deleted,
      o.type, o.library AS log_library, c.last_seq::int AS cursor
      FROM bookmarks b JOIN sync_operations o ON b.id = o.entity_id
      JOIN sync_cursors c ON c.device_id = o.device_id WHERE b.id = ${old.entityId}`;
    expect(row).toEqual({ title: "Archived", library: "legacy", deleted: true,
      type: "DELETE", log_library: "legacy", cursor: 1 });
    for (const method of ["GET", "POST"]) {
      const path = method === "GET" ? "/sync/pull" : "/sync/push";
      expect((await app.request(path, { method, headers: deviceHeaders(old, old) }, bindingsForPair)).status).toBe(409);
    }
  });

  const bindingsForPair = { DATABASE_URL: DATABASE_URL! };
  async function pair(owner: string, name: string, platform: string) {
    const secret = "a".repeat(64);
    const env = { ...bindingsForPair, PERSONAL_EMAIL: owner, BOOTSTRAP_SECRET: secret };
    const headers = { "cf-connecting-ip": name, authorization: "Bearer " + secret };
    const invitation = await app.request("/auth/bootstrap", { method: "POST", headers }, env);
    const { code } = await invitation.json() as { code: string };
    const response = await app.request("/auth/pair", {
      method: "POST", headers: { "cf-connecting-ip": name },
      body: JSON.stringify({ code, name, platform }),
    }, env);
    expect(response.status).toBe(201);
    const device = await response.json() as Device & Session & { library: string };
    expect(device.library).toBe(platform);
    return deviceHeaders(device, device);
  }

  test("four paired installations separate bookmark libraries and share manual snapshots", async () => {
    const a = await pair(email, "Helium on Ubuntu", "chromium");
    const helium = await pair(email, "Helium on CachyOS", "chromium");
    const zen = await pair(email, "Zen on Ubuntu", "firefox");
    const b = await pair(email, "Zen on CachyOS", "firefox");
    const other = await pair("other-" + email, "Elsewhere", "firefox");
    type Headers = Record<string, string>;
    async function push(headers: Headers, ...changes: Record<string, unknown>[]) {
      const operations = changes.map(change => op({ userId: headers["x-user-id"],
        deviceId: headers["x-device-id"], ...change }));
      const response = await app.request("/sync/push", { method: "POST", headers,
        body: JSON.stringify({ operations, library: "firefox" }) }, bindingsForPair);
      return PushResponseSchema.parse(await response.json());
    }
    async function pull(headers: Headers, cursor = 0) {
      const response = await app.request("/sync/pull?library=chromium&cursor=" + cursor,
        { headers }, bindingsForPair);
      return PullResponseSchema.parse(await response.json());
    }
    const folder = (entityId: string, parentId = "toolbar") => ({ entityId, type: "CREATE",
      payload: { kind: "folder", title: "Work", position: 0, parentId } });
    const h = crypto.randomUUID(), z = crypto.randomUUID(), child = crypto.randomUUID();
    const create = { ...folder(h), timestamp: Date.now(), operationId: crypto.randomUUID() };
    const first = await push(a, create, folder(child, h));
    expect(first.results.map(r => r.status)).toEqual(["applied", "applied"]);
    expect(await pull(b)).toEqual({ operations: [], cursor: 0, hasMore: false });
    const second = await push(b, folder(z));
    expect(second.serverCursor).toBeGreaterThan(first.serverCursor);
    expect(await push(a, create)).toMatchObject({ results: [{ status: "duplicate" }], serverCursor: first.serverCursor });
    const wrongCursor = await app.request("/sync/pull?cursor=" + second.serverCursor,
      { headers: helium }, bindingsForPair);
    expect(wrongCursor.status).toBe(400);
    const refused = await push(zen, folder(h), folder(crypto.randomUUID(), h),
      { entityId: z, type: "MOVE", payload: { parentId: h, position: 0 } },
      { entityId: child, type: "UPDATE", payload: { title: "foreign" } },
      { entityId: h, type: "DELETE", payload: {} },
      { ...folder(crypto.randomUUID()), operationId: create.operationId },
      { entityId: old.entityId, type: "DELETE", payload: {} });
    expect(refused.results.map(r => r.status)).toEqual(Array(7).fill("rejected"));
    expect(refused.serverCursor).toBe(second.serverCursor);
    expect((await pull(helium)).operations.map(o => o.entityId)).toEqual([h, child]);
    expect((await pull(zen)).operations.map(o => o.entityId)).toEqual([z]);
    expect(await pull(helium, first.serverCursor)).toEqual({ operations: [], cursor: first.serverCursor, hasMore: false });
    expect(await pull(other)).toEqual({ operations: [], cursor: 0, hasMore: false });
    expect((await push(other, folder(z))).results[0]?.status).toBe("rejected");
    const rows = await raw`SELECT id,position::int AS pos,title FROM bookmarks
      WHERE user_id = ${old.userId} AND library <> 'legacy' AND deleted_at IS NULL`;
    expect(rows).toHaveLength(3);
    for (const row of rows) expect(row).toMatchObject({ pos: 0, title: "Work" });
    const dashboard = { authorization: "Bearer " + old.userToken };
    const view = await fetchApp("/bookmarks/tree?library=chromium", { headers: dashboard });
    const tree = await view.text();
    expect(tree).toContain(child);
    expect(tree).not.toContain(z);
    expect(tree).not.toContain("Legacy live");
    const archive = await fetchApp("/bookmarks/tree", { headers: dashboard });
    expect(await archive.text()).toContain("Legacy live");
    expect((await app.request("/bookmarks/tree", { headers: dashboard }, bindingsForPair)).status).toBe(401);
    const removed = await push(helium, { entityId: h, type: "DELETE", payload: {} });
    expect((await pull(a, first.serverCursor)).operations.map(o => o.type)).toEqual(["DELETE"]);
    expect(await pull(b, second.serverCursor)).toEqual({ operations: [], cursor: second.serverCursor, hasMore: false });
    expect(removed.serverCursor).toBeGreaterThan(second.serverCursor);
    expect(await raw`SELECT id FROM bookmarks WHERE user_id = ${old.userId} AND library <> 'legacy' AND deleted_at IS NULL`).toEqual([{ id: z }]);

    const contested = crypto.randomUUID();
    const race = await Promise.all([push(a, folder(contested)), push(b, folder(contested))]);
    expect(race.map(r => r.results[0]?.status).sort()).toEqual(["applied", "rejected"]);
    expect(await raw`SELECT library FROM sync_operations WHERE entity_id = ${contested}`).toHaveLength(1);

    const source = a["x-device-id"]!;
    const call = (headers: Record<string, string>, method = "GET", body?: unknown, path = "") =>
      app.request("/tabs" + path, { method, headers, body: JSON.stringify(body) }, { DATABASE_URL: DATABASE_URL! });
    const read = (headers: Record<string, string>) => call(headers, "GET", undefined, "/" + source);
    const tab = { url: "https://example.org/test", title: "Test" };
    const archived = await call(zen, "GET", undefined, "/" + old.deviceId);
    expect(await archived.json()).toMatchObject({ tabs: [{ title: "Old", url: "https://example.org/old" }] });
    const saved = await call(a, "POST", { tabs: [tab] });
    expect(saved.status).toBe(200);
    const receipt = await saved.json() as { savedAt: number; deviceId: string };
    expect(receipt.deviceId).toBe(source);
    expect(receipt.savedAt).toBeGreaterThan(0);
    for (const body of [
      { tabs: [] }, { tabs: Array(201).fill(tab) }, { tabs: [tab], deviceId: source },
      { tabs: [tab], savedAt: 1 }, { tabs: [{ ...tab, incognito: true }] },
      ...["file:///tmp/x", "javascript:x", "https://user:pass@example.org"].map(url => ({ tabs: [{ ...tab, url }] })),
    ]) expect((await call(a, "POST", body)).status).toBe(400);
    expect((await call(a, "POST", { tabs: ["x".repeat(262145)] })).status).toBe(413);
    expect((await call({ ...b, "x-device-id": source }, "DELETE")).status).toBe(401);
    expect((await read({ ...b, "x-user-id": other["x-user-id"]! })).status).toBe(401);
    expect((await call(other)).status).toBe(200);
    expect(await (await call(other)).json()).toEqual([]);
    expect((await read(other)).status).toBe(404);
    expect((await call(b, "DELETE")).status).toBe(200);
    expect(await (await call(b)).json()).toContainEqual({ ...receipt, name: "Helium on Ubuntu", count: 1 });
    for (const peer of [helium, zen]) {
      expect(await (await read(peer)).json()).toEqual({ ...receipt, tabs: [tab] });
    }
    const snapshot = await read(b);
    expect(snapshot.headers.get("cache-control")).toBe("no-store");
    expect(await snapshot.json()).toEqual({ ...receipt, tabs: [tab] });
    expect((await call(a, "POST", { tabs: [tab, tab] })).status).toBe(200);
    expect(await (await call(b)).json()).toContainEqual(expect.objectContaining({ deviceId: source, count: 2 }));
    expect((await call(a, "DELETE")).status).toBe(200);
    expect((await read(b)).status).toBe(404);
  });

  test("operations log is strictly ordered per user", async () => {
    const rows = await raw`
      SELECT user_id, seq FROM sync_operations ORDER BY user_id, seq`;
    let lastUser = "";
    let lastSeq = 0;
    let monotonic = true;
    for (const row of rows as Array<{ user_id: string; seq: number | string }>) {
      const seq = Number(row.seq);
      if (row.user_id !== lastUser) {
        lastUser = row.user_id;
        lastSeq = 0;
      }
      if (seq <= lastSeq) monotonic = false;
      lastSeq = seq;
    }
    expect(rows.length).toBeGreaterThan(0);
    expect(monotonic).toBe(true);
  });
});

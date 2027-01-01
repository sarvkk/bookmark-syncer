import { expect, mock, test } from "bun:test";
import {
  createKeyVerifier,
  deriveEncryptionKey,
  generateSalt,
  sealOperation,
  type EncryptionConfig,
  type EncryptionStatus,
  type SyncOperation,
  type WireSyncOperation,
} from "@syncer/shared";

interface Node {
  id: string;
  title: string;
  url?: string;
  children?: Node[];
  folderType?: string;
  type?: string;
}

const folder = (id: string, children: Node[], title = id): Node => ({ id, title, children });
const link = (id: string, title: string): Node => ({ id, title, url: "https://example.org/" + title });
let tree: Node;
function find(id: string, node = tree): Node | undefined {
  if (id === node.id) return node;
  for (const child of node.children ?? []) {
    const found = find(id, child);
    if (found) return found;
  }
}

function event() {
  let emit = (_id: string, _details: unknown) => {};
  return {
    addListener(listener: typeof emit) { emit = listener; },
    fire(id: string, details: unknown) { emit(id, details); },
  };
}
let failUpdates = false;
let failNextUpdate = false;
let deletedParent: string | undefined;
const bookmarks = {
  onCreated: event(), onRemoved: event(), onMoved: event(), onChanged: event(),
  getTree: async () => [structuredClone(tree)],
  getChildren: async (id: string) => find(id)!.children!.map(({ children, ...node }) => node),
  getSubTree: async (id: string) => [find(id)],
  async create(input: { parentId: string; index: number; title: string; url?: string }) {
    const node = { ...input, id: crypto.randomUUID(), children: input.url ? undefined : [] };
    find(input.parentId)!.children!.splice(input.index, 0, node);
    bookmarks.onCreated.fire(node.id, node);
    return node;
  },
  async update(id: string, changes: { title: string }) {
    if (failNextUpdate) { failNextUpdate = false; throw new Error("temporary"); }
    if (failUpdates) throw new Error("mock browser unavailable");
    Object.assign(find(id)!, changes);
    bookmarks.onChanged.fire(id, changes);
  },
  async move(id: string, destination: { parentId: string; index: number }) {
    const node = find(id)!;
    const source = tree.children!.find(n => n.children?.includes(node))!;
    source.children!.splice(source.children!.indexOf(node), 1);
    find(destination.parentId)!.children!.splice(destination.index, 0, node);
    bookmarks.onMoved.fire(id, destination);
  },
  async remove(id: string) {
    const node = find(id)!;
    const parent = tree.children!.find(n => n.children?.includes(node))!;
    parent.children!.splice(parent.children!.indexOf(node), 1);
    bookmarks.onRemoved.fire(id, { node });
  },
};
const local = { get: async () => ({}), set: async () => {} };
mock.module("#imports", () => ({ browser: { bookmarks, storage: { local } } }));
const userId = crypto.randomUUID();
const log: WireSyncOperation[] = [];
let encryption: EncryptionStatus = { encryptionSalt: null, encryptionVerifier: null };
let offline = false;
let firefox = false;
const PASSPHRASE = "correct horse battery staple";
const { chromiumAdapter } = await import("../src/adapters/chromium");
const { firefoxAdapter } = await import("../src/adapters/firefox");
mock.module("../src/adapters", () => ({ getBrowserAdapter: () => firefox ? firefoxAdapter : chromiumAdapter }));
mock.module("../src/lib/api-client", () => ({
  ApiError: Error,
  pairDevice: async () => ({
    library: firefox ? "firefox" : "chromium",
    userId,
    deviceId: crypto.randomUUID(),
    deviceToken: crypto.randomUUID(),
    ...encryption,
  }),
  getEncryption: async () => encryption,
  setupEncryptionConfig: async (_auth: unknown, config: EncryptionConfig) => {
    encryption = { encryptionSalt: config.salt, encryptionVerifier: config.verifier };
    return encryption;
  },
  pullOperations: async (_auth: unknown, cursor: number) => {
    if (offline) throw new Error("offline");
    const operations = log.slice(cursor, cursor + 2);
    return { operations, cursor: cursor + operations.length, hasMore: cursor + operations.length < log.length };
  },
  pushOperations: async (_auth: unknown, ops: WireSyncOperation[]) => {
    if (offline) throw new Error("offline");
    return { results: ops.map(op => {
      if (op.type === "CREATE" && op.payload.parentId === deletedParent) {
        return { operationId: op.operationId, status: "rejected", reason: "invalid-parent" };
      }
      log.push(op);
      return { operationId: op.operationId, status: "applied" };
    }) };
  },
}));
const { connectAccount, runSyncCycle, setupEncryption, unlockEncryption } = await import("../src/lib/sync-loop");
const { loadState, resetState, saveState, defaultState } = await import("../src/lib/storage");
const { registerBookmarkListeners } = await import("../src/lib/listeners");
const { serialize } = await import("../src/lib/loop-guard");
const drain = () => serialize(async () => {});
registerBookmarkListeners();

async function connectAndUnlock(code: string, name: string) {
  const paired = await connectAccount(code, name);
  if (!paired.ok) return paired;
  if (!encryption.encryptionSalt || !encryption.encryptionVerifier) {
    return setupEncryption(PASSPHRASE);
  }
  return unlockEncryption(PASSPHRASE);
}

async function sealRemote(op: SyncOperation, library: "chromium" | "firefox" = firefox ? "firefox" : "chromium") {
  const key = await deriveEncryptionKey(PASSPHRASE, encryption.encryptionSalt!);
  return sealOperation(key, { userId, library }, op);
}

test("Zen to Zen merges live nested items once, resumes offline, and suppresses echoes", async () => {
  encryption = { encryptionSalt: null, encryptionVerifier: null };
  firefox = true;
  tree = folder("root", [
    folder("toolbar_____", [folder("work", [link("a", "common"), link("b", "ubuntu")]), link("x", "old")]),
    folder("menu________", []), folder("unfiled_____", []),
  ]);
  expect((await connectAndUnlock("first", "Zen on Ubuntu")).ok).toBe(true);
  expect(log).toHaveLength(4);
  // Wire log must never expose plaintext titles or URLs.
  expect(JSON.stringify(log)).not.toContain("example.org");
  expect(JSON.stringify(log)).not.toContain("ubuntu");
  const first = await loadState();
  expect(first.deviceName).toBe("Zen on Ubuntu");
  await bookmarks.remove("x");
  await bookmarks.update("b", { title: "renamed" });
  await runSyncCycle();
  expect(log.map(op => op.type)).toEqual(["CREATE", "CREATE", "CREATE", "CREATE", "DELETE", "UPDATE"]);
  expect(JSON.stringify(log)).not.toContain("renamed");

  await resetState();
  firefox = true;
  const work = folder("ff", [link("c", "common"), link("d", "cachy")], "work");
  tree = folder("root", [
    folder("toolbar_____", [work, link("y", "old"), { id: "sep", title: "", type: "separator" }]),
    folder("menu________", []), folder("unfiled_____", []),
  ]);
  offline = true;
  expect((await connectAccount("second", "Zen on CachyOS")).ok).toBe(true);
  expect((await unlockEncryption("wrong passphrase")).ok).toBe(false);
  expect((await loadState()).encryptionKey).toBeUndefined();
  expect((await unlockEncryption(PASSPHRASE)).ok).toBe(false);
  expect((await loadState()).deviceName).toBe("Zen on CachyOS");
  expect(work.children).toHaveLength(2);
  expect(log).toHaveLength(6);
  offline = false;
  expect((await runSyncCycle({ force: true })).ok).toBe(true);
  await drain();
  const second = await loadState();
  expect(second.deviceId).not.toBe(first.deviceId);
  expect(second.browserToId.c).toBe(first.browserToId.a);
  expect(work.children!.map(n => n.title).sort()).toEqual(["cachy", "common", "renamed"]);
  expect(find("y")?.title).toBe("old");
  expect(log.slice(6).map(op => op.type)).toEqual(["CREATE", "CREATE"]);
  expect(second.pendingOps).toHaveLength(0);
  expect((await connectAccount("again", "Zen on Ubuntu")).ok).toBe(false);
  await runSyncCycle();
  expect(log).toHaveLength(8);

  const entityId = second.browserToId.c!;
  log.push(await sealRemote({ userId, deviceId: first.deviceId!, entityId, operationId: crypto.randomUUID(),
    timestamp: Date.now(), type: "UPDATE", payload: { title: "remote" } }));
  await runSyncCycle();
  await drain();
  expect(find("c")?.title).toBe("remote");
  expect(second.pendingOps).toHaveLength(0);
  await bookmarks.update("c", { title: "local" });
  await drain();
  expect(second.pendingOps).toHaveLength(1);
  await runSyncCycle();
  expect(find("c")?.title).toBe("local");

  // A fresh installation over the same populated profile matches the final
  // values (including edits) without replaying historical removals.
  await resetState();
  expect((await connectAndUnlock("reinstall", "Zen on Ubuntu")).ok).toBe(true);
  await drain();
  expect(log).toHaveLength(10);
  expect(work.children).toHaveLength(3);
  expect(find("y")).toBeDefined();
  expect((await loadState()).pendingOps).toHaveLength(0);
});

test("remote retries stay local, offline edits win by sequence and tombstones survive pages", async () => {
  await resetState();
  log.length = 0;
  encryption = { encryptionSalt: null, encryptionVerifier: null };
  firefox = false;
  tree = folder("0", [
    { ...folder("1", [link("a", "test")]), folderType: "bookmarks-bar" },
    { ...folder("2", []), folderType: "other" },
  ]);
  expect((await connectAndUnlock("new", "Zen on Ubuntu")).ok).toBe(true);
  const state = await loadState();
  const entityId = state.browserToId.a!;
  const remote = { userId, deviceId: crypto.randomUUID(), entityId, timestamp: Date.now() };
  log.push(await sealRemote({ ...remote, operationId: crypto.randomUUID(), type: "UPDATE", payload: { title: "retry" } }));
  failUpdates = true;
  expect((await runSyncCycle()).ok).toBe(false);
  expect(state.deferredOps).toHaveLength(1);
  failUpdates = false;
  await runSyncCycle();
  expect(state.deferredOps).toHaveLength(0);
  expect(find("a")?.title).toBe("retry");
  expect(log).toHaveLength(2);

  offline = true;
  await bookmarks.update("a", { title: "offline" });
  expect((await runSyncCycle()).ok).toBe(false);
  expect(state.pendingOps).toHaveLength(1);
  const sealedBefore = structuredClone(state.pendingSealedOps);
  log.push(await sealRemote({ ...remote, operationId: crypto.randomUUID(), type: "UPDATE", payload: { title: "other" } }));
  offline = false;
  await runSyncCycle({ force: true });
  await drain();
  expect(Object.keys(sealedBefore).length).toBe(1);
  expect(find("a")?.title).toBe("offline");
  expect(state.pendingOps).toHaveLength(0);
  expect(Object.keys(state.pendingSealedOps)).toHaveLength(0);
  expect(log).toHaveLength(4);

  log.push({ ...remote, operationId: crypto.randomUUID(), type: "MOVE",
    payload: { parentId: "other", position: 0 } });
  await runSyncCycle();
  await drain();
  expect(find("2")?.children?.[0]?.id).toBe("a");
  expect(state.pendingOps).toHaveLength(0);

  log.push({ ...remote, operationId: crypto.randomUUID(), type: "DELETE", payload: {} });
  await runSyncCycle();
  await drain();
  expect(find("a")).toBeUndefined();
  log.push(await sealRemote({ ...remote, operationId: crypto.randomUUID(), type: "CREATE",
    payload: { kind: "bookmark", title: "stale", url: "https://example.org/", parentId: "toolbar", position: 0 } }));
  await runSyncCycle();
  await drain();
  expect(find("1")?.children).toHaveLength(0);
  expect(state.pendingOps).toHaveLength(0);
  expect(log).toHaveLength(7);
});

test("legacy sync stays paused and re-pair cannot discard or resend mixed queues", async () => {
  const entityId = crypto.randomUUID();
  const deviceId = crypto.randomUUID();
  const oldDelete: SyncOperation = { userId, deviceId, entityId, operationId: crypto.randomUUID(),
    timestamp: Date.now(), type: "DELETE", payload: {} };
  const legacy = { ...defaultState(), userId, deviceId, paired: true, deviceToken: "legacy",
    lastCursor: 123, idToBrowser: { [entityId]: "a" }, browserToId: { a: entityId },
    deletedIds: { [entityId]: true as const } };
  log.length = 0;
  encryption = { encryptionSalt: null, encryptionVerifier: null };
  for (const queue of [
    { pendingOps: [oldDelete] }, { deferredOps: [{ operation: oldDelete, attempts: 0 }] },
  ]) {
    const before = { ...legacy, ...queue };
    await saveState(structuredClone(before));
    expect((await runSyncCycle({ force: true })).ok).toBe(false);
    expect((await connectAccount("new", "Helium")).ok).toBe(false);
    expect(await loadState()).toEqual(before);
    expect(log).toHaveLength(0);
  }

  await saveState(legacy);
  firefox = false;
  tree = folder("0", [
    { ...folder("1", [link("a", "reviewed")]), folderType: "bookmarks-bar" },
    { ...folder("2", []), folderType: "other" },
  ]);
  expect((await connectAndUnlock("new", "Helium")).ok).toBe(true);
  const fresh = await loadState();
  expect(fresh.library).toBe("chromium");
  expect(fresh.lastCursor).toBe(1);
  expect(fresh.deletedIds).toEqual({});
  expect(fresh.browserToId.a).not.toBe(entityId);
  expect(log.map(op => op.type)).toEqual(["CREATE"]);
});

async function pairedProfile() {
  await resetState();
  log.length = 0;
  encryption = { encryptionSalt: null, encryptionVerifier: null };
  firefox = false;
  tree = folder("0", [
    { ...folder("1", [link("a", "start"), folder("f", [])]), folderType: "bookmarks-bar" },
    { ...folder("2", []), folderType: "other" },
  ]);
  expect((await connectAndUnlock("new", "Helium")).ok).toBe(true);
  const state = await loadState();
  const remote = { userId, deviceId: crypto.randomUUID(), timestamp: Date.now() };
  async function edit(title: string) {
    log.push(await sealRemote({ ...remote, operationId: crypto.randomUUID(), entityId: state.browserToId.a!,
      type: "UPDATE", payload: { title } }));
  }
  return { state, remote, edit };
}

test("a transient browser failure cannot replay an older title over the winner", async () => {
  const { edit } = await pairedProfile();
  await edit("older");
  await edit("newer");
  failNextUpdate = true;
  expect((await runSyncCycle()).ok).toBe(true);
  expect(find("a")?.title).toBe("newer");
});

test("a persistent failure retains the ordered page before fetching later edits", async () => {
  const { state, edit } = await pairedProfile();
  await edit("first");
  await edit("second");
  await edit("third");
  failUpdates = true;
  try {
    expect((await runSyncCycle()).ok).toBe(false);
    expect(state.deferredOps).toHaveLength(2);
    expect(state.lastCursor).toBe(log.length - 1);
  } finally {
    failUpdates = false;
  }
  await saveState(structuredClone(state));
  expect((await runSyncCycle()).ok).toBe(true);
  expect(find("a")?.title).toBe("third");
  expect((await loadState()).deferredOps).toHaveLength(0);
});

test("rejected offline additions survive parent deletion and allow later pushes and pulls", async () => {
  const { state, remote, edit } = await pairedProfile();
  deletedParent = state.browserToId.f!;
  try {
    const local = await bookmarks.create({ parentId: "f", index: 0, title: "offline", url: "https://example.org/" });
    log.push({ ...remote, operationId: crypto.randomUUID(), entityId: deletedParent, type: "DELETE", payload: {} });
    await edit("unrelated");
    const result = await runSyncCycle();
    expect(result.error).toContain("rejected");
    expect(result.pulled).toBe(2);
    expect(find("a")?.title).toBe("unrelated");
    expect(find(local.id)?.title).toBe("offline");
    expect(state.browserToId.f).toBeUndefined();
    expect(state.rejectedOps).toHaveLength(1);
    expect(state.pendingOps).toHaveLength(0);
    await bookmarks.update("a", { title: "later" });
    expect((await runSyncCycle()).pushed).toBe(1);
    expect(state.rejectedOps).toHaveLength(1);
  } finally {
    deletedParent = undefined;
  }
});

test("setupEncryption detects concurrent server setup without overwriting it", async () => {
  await resetState();
  const salt = generateSalt();
  const key = await deriveEncryptionKey("existing passphrase!", salt, 1000);
  encryption = {
    encryptionSalt: salt,
    encryptionVerifier: await createKeyVerifier(key, userId),
  };
  await saveState({
    ...defaultState(),
    userId,
    deviceId: crypto.randomUUID(),
    deviceToken: crypto.randomUUID(),
    library: "chromium",
    paired: true,
    merging: true,
    deviceName: "Race",
  });
  const result = await setupEncryption("brand new passphrase!!");
  expect(result.ok).toBe(false);
  expect(result.error).toContain("already set up");
  expect((await loadState()).encryptionSalt).toBe(salt);
});

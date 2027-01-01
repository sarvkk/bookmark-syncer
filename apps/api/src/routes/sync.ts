import { Hono } from "hono";
import { and, asc, eq, gt } from "drizzle-orm";
import { syncCursors, syncOperations, users, withPushDatabase } from "@syncer/db";
import {
  EncryptedSyncOperationSchema,
  PullQuerySchema,
  PushRequestSchema,
  WireSyncOperationSchema,
  type PullResponse,
  type PushResponse,
  type WireSyncOperation,
} from "@syncer/shared";
import { devEnabled, requireDevice, getDb } from "../auth";
import type { AppEnv } from "../env";
import { inLog, processPush } from "../sync-service";

export const syncRoutes = new Hono<AppEnv>();

syncRoutes.use("/sync/*", requireDevice);

syncRoutes.post("/sync/push", async (c) => {
  const body = await c.req.json().catch(() => null);
  const library = c.get("library");
  if (!library) return c.json({ error: "Back up bookmarks and pair again" }, 409);
  const parsed = PushRequestSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: "invalid operations", details: parsed.error.flatten() }, 400);
  }

  let operations: WireSyncOperation[] = parsed.data.operations;
  if (!devEnabled(c)) {
    const [owner] = await getDb(c)
      .select({ encryptionVerifier: users.encryptionVerifier })
      .from(users)
      .where(eq(users.id, c.get("userId")))
      .limit(1);
    if (!owner?.encryptionVerifier) {
      return c.json({ error: "encryption setup required" }, 409);
    }
    const encrypted = EncryptedSyncOperationSchema.array().safeParse(operations);
    if (!encrypted.success) {
      return c.json({ error: "encrypted operations required" }, 400);
    }
    operations = encrypted.data;
  }

  const outcome = await withPushDatabase(c.env.DATABASE_URL, getDb(c), db => processPush(db, {
    library,
    userId: c.get("userId"),
    deviceId: c.get("deviceId"),
  }, operations));

  const response: PushResponse = {
    results: outcome.results,
    serverCursor: outcome.serverCursor,
  };
  return c.json(response);
});

syncRoutes.get("/sync/pull", async (c) => {
  const library = c.get("library");
  if (!library) return c.json({ error: "Back up bookmarks and pair again" }, 409);
  const parsed = PullQuerySchema.safeParse(c.req.query());
  if (!parsed.success) {
    return c.json({ error: "invalid query" }, 400);
  }
  const { cursor, limit } = parsed.data;
  const userId = c.get("userId");
  const deviceId = c.get("deviceId");
  const db = getDb(c);

  const log = inLog({ userId, library });
  if (cursor !== 0) {
    const [anchor] = await db.select({ seq: syncOperations.seq }).from(syncOperations)
      .where(and(log, eq(syncOperations.seq, cursor)));
    if (!anchor) return c.json({ error: "invalid library cursor" }, 400);
  }

  const rows = await db
    .select()
    .from(syncOperations)
    .where(and(log, gt(syncOperations.seq, cursor)))
    .orderBy(asc(syncOperations.seq))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;

  const operations: WireSyncOperation[] = [];
  for (const row of page) {
    const candidate = {
      operationId: row.operationId,
      userId: row.userId,
      deviceId: row.deviceId,
      entityId: row.entityId,
      type: row.type as WireSyncOperation["type"],
      payload: row.payload,
      timestamp: Number(row.clientTimestamp),
    };
    const validated = WireSyncOperationSchema.safeParse(candidate);
    if (!validated.success) return c.json({ error: "invalid stored operation" }, 500);
    operations.push(validated.data);
  }

  const nextCursor = page.length > 0 ? Number(page[page.length - 1]!.seq) : cursor;

  await db
    .insert(syncCursors)
    .values({ deviceId, lastSeq: nextCursor, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: syncCursors.deviceId,
      set: { lastSeq: nextCursor, updatedAt: new Date() },
    });

  const response: PullResponse = {
    operations,
    cursor: nextCursor,
    hasMore,
  };
  return c.json(response);
});

import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { and, desc, eq, gte, lt, lte, sql } from "drizzle-orm";
import { devices, tabSnapshotHistory, tabSnapshots, users } from "@syncer/db";
import {
  EncryptedTabUploadSchema,
  MAX_SEALED_TAB_REQUEST_BYTES,
  MAX_TAB_HISTORY,
  TAB_HISTORY_DAYS,
  TabReceiptSchema,
} from "@syncer/shared";
import { devEnabled, getDb, requireDevice } from "../auth";
import type { AppEnv } from "../env";

export const tabRoutes = new Hono<AppEnv>();

tabRoutes.use("*", async (c, next) => {
  if (devEnabled(c)) return c.json({ error: "pairing required" }, 401);
  await next();
}, requireDevice);

const HOUR_MS = 3_600_000;
const historyCutoff = () => new Date(Date.now() - TAB_HISTORY_DAYS * 24 * HOUR_MS);

const receipt = { deviceId: tabSnapshots.deviceId, savedAt: tabSnapshots.savedAt };

tabRoutes.post("/", bodyLimit({
  maxSize: MAX_SEALED_TAB_REQUEST_BYTES,
  onError: (c) => c.json({ error: "snapshot too large" }, 413),
}), async (c) => {
  const [owner] = await getDb(c)
    .select({ encryptionVerifier: users.encryptionVerifier })
    .from(users)
    .where(eq(users.id, c.get("userId")))
    .limit(1);
  if (!owner?.encryptionVerifier) {
    return c.json({ error: "encryption setup required" }, 409);
  }
  const parsed = EncryptedTabUploadSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: "encrypted snapshot required" }, 400);
  const { sealed, count } = parsed.data;
  const [row] = await getDb(c).insert(tabSnapshots)
    .values({ deviceId: c.get("deviceId"), tabs: null, sealed, tabCount: count })
    .onConflictDoUpdate({
      target: tabSnapshots.deviceId,
      set: { tabs: null, sealed, tabCount: count, savedAt: sql`clock_timestamp()` },
    }).returning(receipt);
  // Keep the fullest capture of each hour, so reopening a browser with one tab
  // cannot erase what was open before. A failure here makes the client retry.
  const savedAt = row!.savedAt;
  await getDb(c).insert(tabSnapshotHistory)
    .values({
      deviceId: row!.deviceId, hour: Math.floor(savedAt.getTime() / HOUR_MS), sealed, tabCount: count, savedAt,
    })
    .onConflictDoUpdate({
      target: [tabSnapshotHistory.deviceId, tabSnapshotHistory.hour],
      set: { sealed, tabCount: count, savedAt },
      setWhere: lte(tabSnapshotHistory.tabCount, count),
    });
  await getDb(c).delete(tabSnapshotHistory).where(and(
    eq(tabSnapshotHistory.deviceId, row!.deviceId), lt(tabSnapshotHistory.savedAt, historyCutoff()),
  ));
  return c.json({ deviceId: row!.deviceId, savedAt: row!.savedAt.getTime() });
});

tabRoutes.get("/", async (c) => {
  const rows = await getDb(c).select({
    ...receipt,
    name: devices.name,
    count: sql<number>`coalesce(${tabSnapshots.tabCount}, jsonb_array_length(${tabSnapshots.tabs}))`,
    encrypted: sql<boolean>`${tabSnapshots.sealed} IS NOT NULL`,
  }).from(tabSnapshots).innerJoin(devices, eq(tabSnapshots.deviceId, devices.id))
    .where(eq(devices.userId, c.get("userId")))
    .orderBy(desc(tabSnapshots.savedAt)).limit(100);
  return c.json(rows.map(row => ({ ...row, count: Number(row.count), savedAt: row.savedAt.getTime() })));
});

tabRoutes.get("/history", async (c) => {
  const rows = await getDb(c).select({
    id: tabSnapshotHistory.id,
    deviceId: tabSnapshotHistory.deviceId,
    savedAt: tabSnapshotHistory.savedAt,
    name: devices.name,
    count: tabSnapshotHistory.tabCount,
  }).from(tabSnapshotHistory).innerJoin(devices, eq(tabSnapshotHistory.deviceId, devices.id))
    .where(and(eq(devices.userId, c.get("userId")), gte(tabSnapshotHistory.savedAt, historyCutoff())))
    .orderBy(desc(tabSnapshotHistory.savedAt)).limit(MAX_TAB_HISTORY);
  return c.json(rows.map(row => ({ ...row, savedAt: row.savedAt.getTime() })));
});

tabRoutes.get("/history/:id", async (c) => {
  const id = TabReceiptSchema.shape.deviceId.safeParse(c.req.param("id"));
  if (!id.success) return c.json({ error: "invalid snapshot" }, 400);
  const [row] = await getDb(c).select({
    deviceId: tabSnapshotHistory.deviceId,
    savedAt: tabSnapshotHistory.savedAt,
    sealed: tabSnapshotHistory.sealed,
    count: tabSnapshotHistory.tabCount,
  }).from(tabSnapshotHistory).innerJoin(devices, eq(tabSnapshotHistory.deviceId, devices.id))
    .where(and(eq(devices.userId, c.get("userId")), eq(tabSnapshotHistory.id, id.data)));
  if (!row) return c.json({ error: "snapshot unavailable" }, 404);
  return c.json({ ...row, savedAt: row.savedAt.getTime() });
});

tabRoutes.get("/:source", async (c) => {
  const source = TabReceiptSchema.shape.deviceId.safeParse(c.req.param("source"));
  if (!source.success) return c.json({ error: "invalid source" }, 400);
  const [row] = await getDb(c).select({
    ...receipt,
    tabs: tabSnapshots.tabs,
    sealed: tabSnapshots.sealed,
    tabCount: tabSnapshots.tabCount,
  })
    .from(tabSnapshots).innerJoin(devices, eq(tabSnapshots.deviceId, devices.id))
    .where(and(eq(devices.userId, c.get("userId")), eq(tabSnapshots.deviceId, source.data)));
  if (!row) return c.json({ error: "snapshot unavailable" }, 404);
  if (row.sealed) {
    return c.json({
      deviceId: row.deviceId,
      savedAt: row.savedAt.getTime(),
      sealed: row.sealed,
      count: Number(row.tabCount ?? 0),
    });
  }
  return c.json({ deviceId: row.deviceId, savedAt: row.savedAt.getTime(), tabs: row.tabs });
});

tabRoutes.delete("/", async (c) => {
  await getDb(c).delete(tabSnapshotHistory).where(eq(tabSnapshotHistory.deviceId, c.get("deviceId")));
  await getDb(c).delete(tabSnapshots).where(eq(tabSnapshots.deviceId, c.get("deviceId")));
  return c.json({ deleted: true });
});

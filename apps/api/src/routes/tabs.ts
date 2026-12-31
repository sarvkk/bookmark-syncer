import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { and, desc, eq, sql } from "drizzle-orm";
import { devices, tabSnapshots } from "@syncer/db";
import { MAX_TAB_BYTES, TabReceiptSchema, TabUploadSchema } from "@syncer/shared";
import { devEnabled, getDb, requireDevice } from "../auth";
import type { AppEnv } from "../env";

export const tabRoutes = new Hono<AppEnv>();

tabRoutes.use("*", async (c, next) => {
  if (devEnabled(c)) return c.json({ error: "pairing required" }, 401);
  await next();
}, requireDevice);

const receipt = { deviceId: tabSnapshots.deviceId, savedAt: tabSnapshots.savedAt };

tabRoutes.post("/", bodyLimit({
  maxSize: MAX_TAB_BYTES,
  onError: (c) => c.json({ error: "snapshot too large" }, 413),
}), async (c) => {
  const parsed = TabUploadSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: "invalid snapshot" }, 400);
  const { tabs } = parsed.data;
  const [row] = await getDb(c).insert(tabSnapshots)
    .values({ deviceId: c.get("deviceId"), tabs })
    .onConflictDoUpdate({
      target: tabSnapshots.deviceId,
      set: { tabs, savedAt: sql`clock_timestamp()` },
    }).returning(receipt);
  return c.json({ deviceId: row!.deviceId, savedAt: row!.savedAt.getTime() });
});

tabRoutes.get("/", async (c) => {
  const rows = await getDb(c).select({
    ...receipt, name: devices.name, count: sql<number>`jsonb_array_length(${tabSnapshots.tabs})`,
  }).from(tabSnapshots).innerJoin(devices, eq(tabSnapshots.deviceId, devices.id))
    .where(eq(devices.userId, c.get("userId")))
    .orderBy(desc(tabSnapshots.savedAt)).limit(100);
  return c.json(rows.map(row => ({ ...row, savedAt: row.savedAt.getTime() })));
});

tabRoutes.get("/:source", async (c) => {
  const source = TabReceiptSchema.shape.deviceId.safeParse(c.req.param("source"));
  if (!source.success) return c.json({ error: "invalid source" }, 400);
  const [row] = await getDb(c).select({ ...receipt, tabs: tabSnapshots.tabs })
    .from(tabSnapshots).innerJoin(devices, eq(tabSnapshots.deviceId, devices.id))
    .where(and(eq(devices.userId, c.get("userId")), eq(tabSnapshots.deviceId, source.data)));
  if (!row) return c.json({ error: "snapshot unavailable" }, 404);
  return c.json({ ...row, savedAt: row.savedAt.getTime() });
});

tabRoutes.delete("/", async (c) => {
  await getDb(c).delete(tabSnapshots).where(eq(tabSnapshots.deviceId, c.get("deviceId")));
  return c.json({ deleted: true });
});

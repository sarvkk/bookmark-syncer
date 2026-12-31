import { Hono, type Context } from "hono";
import { and, eq, gt, sql } from "drizzle-orm";
import { devices, users } from "@syncer/db";
import { DevRegisterSchema, PairCodeSchema, PairRequestSchema } from "@syncer/shared";
import { bearerToken, devEnabled, getDb, randomToken, requireDevice, sha256Hex } from "../auth";
import type { AppEnv } from "../env";

export const authRoutes = new Hono<AppEnv>();

authRoutes.post("/auth/dev/register", async (c) => {
  if (!devEnabled(c)) return c.json({ error: "disabled" }, 404);
  const parsed = DevRegisterSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: "invalid body" }, 400);
  const token = randomToken();
  const [user] = await getDb(c).insert(users)
    .values({ email: parsed.data.email.toLowerCase(), authTokenHash: await sha256Hex(token) })
    .onConflictDoNothing().returning({ id: users.id });
  if (!user) return c.json({ error: "already registered" }, 409);
  return c.json({ userId: user.id, userToken: token }, 201);
});

// A pending installation has no valid bearer. Redemption atomically replaces
// its unique invitation digest with a device digest, even across Workers.
async function invite(c: Context<AppEnv>, userId: string) {
  const code = randomToken();
  const [row] = await getDb(c).insert(devices).values({
    userId, name: "Pending", platform: "pending", tokenHash: "invite:" + await sha256Hex(code),
  }).returning({ createdAt: devices.createdAt });
  return c.json({ code, expiresAt: row!.createdAt.getTime() + 300_000 }, 201);
}

authRoutes.post("/auth/bootstrap", async (c) => {
  const secret = PairCodeSchema.safeParse(c.env?.BOOTSTRAP_SECRET);
  const owner = DevRegisterSchema.safeParse({ email: c.env?.PERSONAL_EMAIL });
  if (!secret.success || !owner.success) return c.json({ error: "disabled" }, 404);
  const supplied = bearerToken(c);
  if (!supplied || await sha256Hex(supplied) !== await sha256Hex(secret.data)) {
    return c.json({ error: "unauthorized" }, 401);
  }
  const email = owner.data.email.toLowerCase();
  const db = getDb(c);
  await db.insert(users).values({ email, authTokenHash: await sha256Hex(randomToken()) })
    .onConflictDoNothing({ target: users.email });
  const [user] = await db.select({ id: users.id }).from(users).where(eq(users.email, email));
  return invite(c, user!.id);
});

authRoutes.post("/auth/invite", requireDevice, async (c) => {
  if (devEnabled(c)) return c.json({ error: "disabled" }, 404);
  return invite(c, c.get("userId"));
});

authRoutes.post("/auth/pair", async (c) => {
  if (devEnabled(c)) return c.json({ error: "disabled" }, 404);
  const parsed = PairRequestSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: "invalid request" }, 400);
  const { name, platform, code } = parsed.data;
  const deviceToken = randomToken();
  const [device] = await getDb(c).update(devices)
    .set({ name, platform, scopedBookmarks: true, tokenHash: "paired:" + await sha256Hex(deviceToken) })
    .where(and(
      eq(devices.tokenHash, "invite:" + await sha256Hex(code)),
      gt(devices.createdAt, sql`clock_timestamp() - interval '5 minutes'`),
    )).returning({ deviceId: devices.id, userId: devices.userId });
  if (!device) return c.json({ error: "invalid or expired invitation" }, 401);
  return c.json({ ...device, deviceToken, library: platform }, 201);
});

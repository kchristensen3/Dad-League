import { and, asc, eq, ne } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { type Me, nativePushTokenSchema, pushSubscriptionSchema, updateProfileSchema } from "../../shared/schemas.js";
import { db, schema } from "../db/client.js";
import { env } from "../env.js";
import { type AppEnv, type SessionUser, destroySession, getSessionUser, requireUser } from "../lib/auth.js";
import { iso, parseBody } from "../lib/http.js";
import { anyPushEnabled, sendTestToUser } from "../lib/push.js";
import { deletePhotoFiles } from "../lib/storage.js";

export const toMe = (u: SessionUser): Me => ({
  id: u.id,
  name: u.name,
  email: u.email,
  avatarUrl: u.avatarUrl,
  location: u.location,
  availability: u.availability,
  interests: u.interests,
  notificationPrefs: u.notificationPrefs,
  createdAt: iso(u.createdAt),
});

export const meRoutes = new Hono<AppEnv>()
  // Not behind requireUser: the client asks this to learn whether it is signed in.
  .get("/", async (c) => {
    const user = await getSessionUser(c);
    return c.json({ user: user ? toMe(user) : null });
  })

  .patch("/", requireUser, async (c) => {
    const body = await parseBody(c, updateProfileSchema);
    const [updated] = await db
      .update(schema.users)
      .set(body)
      .where(eq(schema.users.id, c.var.user.id))
      .returning();
    return c.json({ user: toMe(updated!) });
  })

  .delete("/", requireUser, async (c) => {
    const userId = c.var.user.id;
    await deletePhotoFiles({ uploaderId: userId });
    await db.transaction(async (tx) => {
      // Hand each owned league to its longest-standing other member; delete leagues left empty.
      const owned = await tx.select().from(schema.leagues).where(eq(schema.leagues.ownerId, userId));
      for (const league of owned) {
        const [heir] = await tx
          .select()
          .from(schema.leagueMembers)
          .where(and(eq(schema.leagueMembers.leagueId, league.id), ne(schema.leagueMembers.userId, userId)))
          .orderBy(asc(schema.leagueMembers.joinedAt))
          .limit(1);
        if (heir) {
          await tx.update(schema.leagues).set({ ownerId: heir.userId }).where(eq(schema.leagues.id, league.id));
          await tx
            .update(schema.leagueMembers)
            .set({ role: "owner" })
            .where(and(eq(schema.leagueMembers.leagueId, league.id), eq(schema.leagueMembers.userId, heir.userId)));
        } else {
          await tx.delete(schema.leagues).where(eq(schema.leagues.id, league.id));
        }
      }
      await tx.delete(schema.users).where(eq(schema.users.id, userId));
    });
    await destroySession(c);
    return c.json({ ok: true });
  })

  .get("/push", (c) =>
    c.json({ enabled: env.pushEnabled, publicKey: env.VAPID_PUBLIC_KEY ?? null, nativeEnabled: env.apnsEnabled }),
  )

  .post("/push", requireUser, async (c) => {
    const sub = await parseBody(c, pushSubscriptionSchema);
    await db
      .insert(schema.pushSubscriptions)
      .values({ userId: c.var.user.id, endpoint: sub.endpoint, p256dh: sub.keys.p256dh, auth: sub.keys.auth })
      .onConflictDoUpdate({
        target: schema.pushSubscriptions.endpoint,
        set: { userId: c.var.user.id, p256dh: sub.keys.p256dh, auth: sub.keys.auth },
      });
    return c.json({ ok: true });
  })

  .post("/push/test", requireUser, async (c) => {
    if (!anyPushEnabled()) throw new HTTPException(503, { message: "Push notifications aren't set up on this server yet" });
    const result = await sendTestToUser(c.var.user.id);
    if (result.devices === 0) throw new HTTPException(409, { message: "No devices are signed up for notifications yet" });
    return c.json(result);
  })

  // The iPhone app registers its APNs device token here (Web Push subscriptions use POST /push).
  .post("/push/native", requireUser, async (c) => {
    const { token, platform } = await parseBody(c, nativePushTokenSchema);
    await db
      .insert(schema.nativePushTokens)
      .values({ userId: c.var.user.id, token, platform })
      .onConflictDoUpdate({ target: schema.nativePushTokens.token, set: { userId: c.var.user.id, platform } });
    return c.json({ ok: true });
  })

  .delete("/push/native", requireUser, async (c) => {
    const token = c.req.query("token");
    if (token) {
      await db
        .delete(schema.nativePushTokens)
        .where(and(eq(schema.nativePushTokens.token, token), eq(schema.nativePushTokens.userId, c.var.user.id)));
    }
    return c.json({ ok: true });
  })

  .delete("/push", requireUser, async (c) => {
    const endpoint = c.req.query("endpoint");
    if (endpoint) {
      await db
        .delete(schema.pushSubscriptions)
        .where(and(eq(schema.pushSubscriptions.endpoint, endpoint), eq(schema.pushSubscriptions.userId, c.var.user.id)));
    }
    return c.json({ ok: true });
  });

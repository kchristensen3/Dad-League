/**
 * Push notifications: Web Push (installed PWAs on iOS 16.4+, Android and desktop) and APNs (the iPhone app).
 * Callers don't care which: `notifyLeague` / `notifyUsers` reach every device a person has signed up.
 */
import { and, eq, inArray, ne } from "drizzle-orm";
import * as webpush from "web-push";
import type { NotificationPrefs } from "../../shared/schemas.js";
import { db, schema } from "../db/client.js";
import { env } from "../env.js";
import { sendApns } from "./apns.js";

if (env.pushEnabled) {
  webpush.setVapidDetails(env.VAPID_SUBJECT, env.VAPID_PUBLIC_KEY!, env.VAPID_PRIVATE_KEY!);
}

/** True when at least one kind of push is configured on this server. */
export const anyPushEnabled = () => env.pushEnabled || env.apnsEnabled;

export interface PushPayload {
  title: string;
  body: string;
  url: string;
  tag?: string;
}

interface Delivery {
  devices: number;
  delivered: number;
  expired: number;
}

/** Sends to every device these users have registered. Dead subscriptions and tokens are deleted. */
async function deliver(userIds: string[], payload: PushPayload, ttl: number): Promise<Delivery> {
  const result: Delivery = { devices: 0, delivered: 0, expired: 0 };
  if (userIds.length === 0) return result;
  const subs = env.pushEnabled
    ? await db.select().from(schema.pushSubscriptions).where(inArray(schema.pushSubscriptions.userId, userIds))
    : [];
  const tokens = env.apnsEnabled
    ? await db.select().from(schema.nativePushTokens).where(inArray(schema.nativePushTokens.userId, userIds))
    : [];
  result.devices = subs.length + tokens.length;
  const body = JSON.stringify(payload);
  await Promise.all([
    ...subs.map(async (s) => {
      try {
        await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, body, { TTL: ttl });
        result.delivered++;
      } catch (err) {
        const status = (err as { statusCode?: number }).statusCode;
        if (status === 404 || status === 410) {
          result.expired++;
          await db.delete(schema.pushSubscriptions).where(eq(schema.pushSubscriptions.id, s.id));
        } else {
          console.error("web push failed", status, (err as Error).message);
        }
      }
    }),
    ...tokens.map(async (t) => {
      const sent = await sendApns(t.token, payload, ttl);
      if (sent === "sent") result.delivered++;
      if (sent === "gone") {
        result.expired++;
        await db.delete(schema.nativePushTokens).where(eq(schema.nativePushTokens.id, t.id));
      }
    }),
  ]);
  return result;
}

/**
 * Sends straight to every device one user has registered, ignoring category settings.
 * Used by "Send me a test notification". Reports what happened so the UI can explain it.
 */
export async function sendTestToUser(userId: string): Promise<Delivery> {
  return deliver(
    [userId],
    { title: "🏆 Dad League", body: "Test notification. If you can read this, you're all set.", url: "/me", tag: "test" },
    600,
  );
}

/** Notify specific users, respecting their per-category preferences. Never throws. */
export async function notifyUsers(userIds: string[], category: keyof NotificationPrefs, payload: PushPayload) {
  if (!anyPushEnabled() || userIds.length === 0) return;
  try {
    const recipients = await db
      .select({ id: schema.users.id, prefs: schema.users.notificationPrefs })
      .from(schema.users)
      .where(inArray(schema.users.id, userIds));
    const ids = recipients.filter((r) => r.prefs[category] !== false).map((r) => r.id);
    await deliver(ids, payload, 3600);
  } catch (err) {
    console.error("push failed", err);
  }
}

/** Notify every member of a league except the actor (null = no one excluded). Never throws. */
export async function notifyLeague(
  leagueId: string,
  actorId: string | null,
  category: keyof NotificationPrefs,
  payload: PushPayload,
) {
  if (!anyPushEnabled()) return;
  try {
    const members = await db
      .select({ id: schema.leagueMembers.userId })
      .from(schema.leagueMembers)
      .where(and(eq(schema.leagueMembers.leagueId, leagueId), actorId ? ne(schema.leagueMembers.userId, actorId) : undefined));
    await notifyUsers(members.map((m) => m.id), category, payload);
  } catch (err) {
    console.error("push failed", err);
  }
}

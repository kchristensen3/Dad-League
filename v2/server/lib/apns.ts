/**
 * Apple Push Notification service, for the iPhone app (Web Push covers browsers and the PWA).
 * Token-based auth (a .p8 key) over HTTP/2 using only Node built-ins.
 */
import { createPrivateKey, type KeyObject, sign } from "node:crypto";
import { type ClientHttp2Session, type ClientHttp2Stream, connect, constants } from "node:http2";
import { env } from "../env.js";

export interface ApnsPayload {
  title: string;
  body: string;
  url: string;
  tag?: string;
}

/** "gone" means the device token is dead (app deleted, notifications reset) and should be forgotten. */
export type ApnsResult = "sent" | "gone" | "failed";

const ORIGIN = env.APNS_SANDBOX ? "https://api.sandbox.push.apple.com" : "https://api.push.apple.com";
const GONE_REASONS = new Set(["BadDeviceToken", "Unregistered", "DeviceTokenNotForTopic"]);

/** APNs device tokens are hex. Checked on the way in so a token can never change the request path. */
export const APNS_TOKEN_PATTERN = /^[0-9a-fA-F]{32,200}$/;

let key: KeyObject | null = null;
function privateKey() {
  if (!key) {
    // The .p8 file is PEM text; pasted secrets sometimes carry escaped newlines.
    const body = env.APNS_PRIVATE_KEY!
      .replace(/\\n/g, "\n")
      .replace(/-----(BEGIN|END) PRIVATE KEY-----/g, "")
      .replace(/\s+/g, "");
    key = createPrivateKey({ key: Buffer.from(body, "base64"), format: "der", type: "pkcs8" });
  }
  return key;
}

let jwt: { token: string; issuedAt: number } | null = null;
/** Apple rejects tokens older than an hour and refreshes more often than every 20 minutes; reuse for 40. */
function bearer(now = Date.now()) {
  if (jwt && now - jwt.issuedAt < 40 * 60_000) return jwt.token;
  const part = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const input = `${part({ alg: "ES256", kid: env.APNS_KEY_ID })}.${part({
    iss: env.APNS_TEAM_ID ?? env.APPLE_TEAM_ID,
    iat: Math.floor(now / 1000),
  })}`;
  const signature = sign("sha256", Buffer.from(input), { key: privateKey(), dsaEncoding: "ieee-p1363" });
  jwt = { token: `${input}.${signature.toString("base64url")}`, issuedAt: now };
  return jwt.token;
}

let session: ClientHttp2Session | null = null;
/** Apple asks senders to keep one connection open and reuse it, so this is shared across pushes. */
function connection() {
  if (!session || session.closed || session.destroyed) {
    const s = connect(ORIGIN);
    s.on("error", (err) => console.error("APNs connection error:", err.message));
    s.on("goaway", () => s.close());
    s.on("close", () => {
      if (session === s) session = null;
    });
    s.unref();
    session = s;
  }
  return session;
}

export function apnsBody(payload: ApnsPayload) {
  return {
    aps: {
      alert: { title: payload.title, body: payload.body },
      sound: "default",
      ...(payload.tag ? { "thread-id": payload.tag } : {}),
    },
    url: payload.url,
  };
}

/** Sends one notification. Never throws. */
export function sendApns(token: string, payload: ApnsPayload, ttlSeconds: number): Promise<ApnsResult> {
  if (!env.apnsEnabled || !APNS_TOKEN_PATTERN.test(token)) return Promise.resolve("failed");
  return new Promise((resolve) => {
    let req: ClientHttp2Stream;
    try {
      req = connection().request({
        ":method": "POST",
        ":path": `/3/device/${token}`,
        authorization: `bearer ${bearer()}`,
        "apns-topic": env.APNS_BUNDLE_ID,
        "apns-push-type": "alert",
        "apns-priority": "10",
        "apns-expiration": String(Math.floor(Date.now() / 1000) + ttlSeconds),
        // Like the Web Push tag: a newer notification about the same chat or event replaces the older one.
        ...(payload.tag ? { "apns-collapse-id": payload.tag.slice(0, 64) } : {}),
        "content-type": "application/json",
      });
    } catch (err) {
      console.error("APNs push failed:", (err as Error).message);
      resolve("failed");
      return;
    }
    let status = 0;
    let data = "";
    let settled = false;
    const done = (r: ApnsResult) => {
      if (!settled) {
        settled = true;
        resolve(r);
      }
    };
    req.setEncoding("utf8");
    req.on("response", (headers) => {
      status = Number(headers[":status"]);
    });
    req.on("data", (chunk: string) => {
      data += chunk;
    });
    req.on("end", () => {
      if (status === 200) return done("sent");
      let reason = "";
      try {
        reason = (JSON.parse(data) as { reason?: string }).reason ?? "";
      } catch {
        // no body
      }
      if (status === 410 || GONE_REASONS.has(reason)) return done("gone");
      console.error("APNs push failed:", status, reason);
      done("failed");
    });
    req.on("error", (err) => {
      console.error("APNs push failed:", err.message);
      done("failed");
    });
    req.setTimeout(10_000, () => {
      req.close(constants.NGHTTP2_CANCEL);
      done("failed");
    });
    req.end(JSON.stringify(apnsBody(payload)));
  });
}

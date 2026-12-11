import { z } from "zod";

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().default(3000),
  DATABASE_URL: z.string().default("postgres://postgres:postgres@localhost:5432/dadleague"),
  /** Public origin, e.g. https://dadleague.up.railway.app. Falls back to Railway's injected domain. */
  APP_URL: z.string().url().optional(),
  RAILWAY_PUBLIC_DOMAIN: z.string().optional(),
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  /** Sign in with Apple: the Services ID (not the App ID), Team ID, and the Sign in with Apple key (.p8). */
  APPLE_CLIENT_ID: z.string().optional(),
  APPLE_TEAM_ID: z.string().optional(),
  APPLE_KEY_ID: z.string().optional(),
  APPLE_PRIVATE_KEY: z.string().optional(),
  /** Enables the email-only sign-in form. Never set this in production. */
  DEV_LOGIN: z.stringbool().default(false),
  ANTHROPIC_API_KEY: z.string().optional(),
  /** Google Maps Platform key with Places API (New) and Maps Static API enabled. Used server-side only. */
  GOOGLE_MAPS_API_KEY: z.string().optional(),
  /** Photo storage: any S3-compatible bucket (e.g. a Railway Storage Bucket). */
  S3_BUCKET: z.string().optional(),
  S3_ENDPOINT: z.string().url().optional(),
  S3_REGION: z.string().default("auto"),
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),
  S3_FORCE_PATH_STYLE: z.stringbool().default(false),
  /** Local photo directory, used when no bucket is configured (dev/tests only). */
  UPLOAD_DIR: z.string().default("uploads"),
  /** Background jobs (series generation, reminders, the Commissioner). On by default except in tests. */
  SCHEDULER: z.stringbool().optional(),
  VAPID_PUBLIC_KEY: z.string().optional(),
  VAPID_PRIVATE_KEY: z.string().optional(),
  VAPID_SUBJECT: z.string().default("mailto:admin@example.com"),
  /**
   * iPhone app push (APNs): an Apple Push Notifications key (.p8) from developer.apple.com > Keys.
   * APNS_TEAM_ID falls back to APPLE_TEAM_ID. TestFlight and App Store builds use Apple's production
   * servers; set APNS_SANDBOX=true only for builds run straight from Xcode.
   */
  APNS_KEY_ID: z.string().optional(),
  APNS_TEAM_ID: z.string().optional(),
  APNS_PRIVATE_KEY: z.string().optional(),
  APNS_BUNDLE_ID: z.string().default("com.kchristensen.dadleague"),
  APNS_SANDBOX: z.stringbool().default(false),
});

// Values are trimmed (pasted secrets often pick up a trailing space or newline), and blank
// values (e.g. `GOOGLE_CLIENT_ID=` pasted from .env.example) count as unset.
const raw = Object.fromEntries(
  Object.entries(process.env)
    .map(([k, v]) => [k, v?.trim()] as const)
    .filter(([, v]) => v !== undefined && v !== ""),
) as Record<string, string>;
const result = schema.safeParse(raw);
if (!result.success) {
  const lines = result.error.issues.map((i) => `  - ${i.path.join(".") || "(env)"}: ${i.message}`);
  console.error(`\nDad League can't start: these environment variables are invalid.\n${lines.join("\n")}\n`);
  process.exit(1);
}
const parsed = result.data;

const problems: string[] = [];
if (parsed.NODE_ENV === "production") {
  if (!raw.DATABASE_URL) problems.push("DATABASE_URL is not set. On Railway, set it to ${{Postgres.DATABASE_URL}}.");
  else if (/@(localhost|127\.0\.0\.1)[:/]/.test(parsed.DATABASE_URL)) {
    problems.push("DATABASE_URL points at localhost (copied from .env.example?). On Railway, use ${{Postgres.DATABASE_URL}}.");
  }
  if (parsed.APP_URL && !parsed.APP_URL.startsWith("https://")) problems.push("APP_URL must start with https://");
}
if (problems.length) {
  console.error(`\nDad League can't start:\n${problems.map((p) => `  - ${p}`).join("\n")}\n`);
  process.exit(1);
}
if (parsed.NODE_ENV === "production" && parsed.DEV_LOGIN) {
  console.warn("DEV_LOGIN is ignored in production. Remove it from this service's variables.");
  parsed.DEV_LOGIN = false;
}

export const env = {
  ...parsed,
  appUrl:
    parsed.APP_URL ??
    (parsed.RAILWAY_PUBLIC_DOMAIN
      ? `https://${parsed.RAILWAY_PUBLIC_DOMAIN}`
      : `http://localhost:${parsed.NODE_ENV === "production" ? parsed.PORT : 5173}`),
  isProd: parsed.NODE_ENV === "production",
  googleEnabled: Boolean(parsed.GOOGLE_CLIENT_ID && parsed.GOOGLE_CLIENT_SECRET),
  appleEnabled: Boolean(parsed.APPLE_CLIENT_ID && parsed.APPLE_TEAM_ID && parsed.APPLE_KEY_ID && parsed.APPLE_PRIVATE_KEY),
  aiEnabled: Boolean(parsed.ANTHROPIC_API_KEY),
  mapsEnabled: Boolean(parsed.GOOGLE_MAPS_API_KEY),
  /** Web Push (browsers and the installed PWA). */
  pushEnabled: Boolean(parsed.VAPID_PUBLIC_KEY && parsed.VAPID_PRIVATE_KEY),
  /** APNs (the iPhone app). */
  apnsEnabled: Boolean(parsed.APNS_KEY_ID && (parsed.APNS_TEAM_ID ?? parsed.APPLE_TEAM_ID) && parsed.APNS_PRIVATE_KEY),
  s3Enabled: Boolean(parsed.S3_BUCKET && parsed.S3_ACCESS_KEY_ID && parsed.S3_SECRET_ACCESS_KEY),
  /** In production, photos need a bucket: the container's disk is wiped on every deploy. */
  photosEnabled:
    Boolean(parsed.S3_BUCKET && parsed.S3_ACCESS_KEY_ID && parsed.S3_SECRET_ACCESS_KEY) || parsed.NODE_ENV !== "production",
  schedulerEnabled: parsed.SCHEDULER ?? parsed.NODE_ENV !== "test",
};


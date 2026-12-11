import { api } from "./api";

/**
 * The iPhone app is a thin native shell (Capacitor, see v2/ios) that loads this same site.
 * Capacitor injects `window.Capacitor` before our scripts run, so this check needs no import
 * and keeps the plugin code out of the browser's first load.
 */
type CapacitorGlobal = { isNativePlatform?: () => boolean };
export const isNativeApp = () =>
  Boolean((window as unknown as { Capacitor?: CapacitorGlobal }).Capacitor?.isNativePlatform?.());

const NATIVE_SCHEME = "com.kchristensen.dadleague:";
const VERIFIER_KEY = "dl_native_verifier";
// iOS keeps handing back the last link that opened the app (getLaunchUrl), even after the page reloads.
// Each sign-in link holds a one-time code, so we note the last one we acted on and never act on it twice;
// otherwise every reload would retry a used code, fail, reload again and flicker forever.
const HANDLED_KEY = "dl_native_last_link";

const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export const safePath = (p: string | null | undefined) => (p && p.startsWith("/") && !p.startsWith("//") && !p.startsWith("/\\") ? p : "/");

/**
 * Turns off pinch, double-tap and tap-to-type zoom in the app so it feels native, not like a web page.
 * The app's web view honors these viewport limits (Safari ignores them, so browsers keep zoom for
 * accessibility); `gesturestart` is iOS's pinch event and covers anything the limits miss.
 * Only called in the app: the website keeps normal zoom.
 */
export function lockNativeZoom() {
  document
    .querySelector('meta[name="viewport"]')
    ?.setAttribute("content", "width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover");
  document.addEventListener("gesturestart", (e) => e.preventDefault(), { passive: false });
}

/** Opens a page in the in-app Safari sheet (sign-in, calendar files, other sites). */
export async function openInBrowser(url: string) {
  const { Browser } = await import("@capacitor/browser");
  await Browser.open({ url });
}

/**
 * Google won't sign people in inside an app's web view, so the app signs in through the Safari sheet.
 * We keep a random verifier here and send only its hash; the server hands back a one-time code through
 * the app's URL scheme, and only this web view (which holds the verifier) can turn it into a session.
 */
export async function startNativeSignIn(provider: "google" | "apple", returnTo: string) {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  localStorage.setItem(VERIFIER_KEY, verifier);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const params = new URLSearchParams({ returnTo, nativeChallenge: base64url(digest) });
  await openInBrowser(`${window.location.origin}/auth/${provider}?${params}`);
}

async function handleAppUrl(url: string) {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return;
  }
  if (parsed.protocol !== NATIVE_SCHEME) return;
  if (localStorage.getItem(HANDLED_KEY) === url) return;
  localStorage.setItem(HANDLED_KEY, url);
  const { Browser } = await import("@capacitor/browser");
  await Browser.close().catch(() => {});

  const code = parsed.searchParams.get("code");
  if (!code) {
    window.location.assign(safePath(parsed.searchParams.get("next") ?? "/login"));
    return;
  }
  const verifier = localStorage.getItem(VERIFIER_KEY);
  localStorage.removeItem(VERIFIER_KEY);
  const res = await fetch("/auth/native/redeem", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, verifier }),
  }).catch(() => null);
  if (!res?.ok) {
    window.location.assign("/login?error=state");
    return;
  }
  const { returnTo } = (await res.json()) as { returnTo?: string };
  window.location.assign(safePath(returnTo));
}

/**
 * Call once at startup in the app: finishes sign-ins that come back through the URL scheme, opens the
 * right page when a notification is tapped, and keeps this iPhone's push token current on the server.
 */
export async function setUpNativeApp(navigate: (path: string) => void) {
  void setUpNativePush(navigate);
  const { App } = await import("@capacitor/app");
  await App.addListener("appUrlOpen", ({ url }) => void handleAppUrl(url));
  // If iOS closed the app while the user was signing in, the link arrives as the launch URL.
  const launch = await App.getLaunchUrl();
  if (launch?.url) void handleAppUrl(launch.url);
}

// ---- Push notifications (APNs) ----

const PUSH_TOKEN_KEY = "dl_native_push_token";

type CapacitorPlugins = { isPluginAvailable?: (name: string) => boolean };
/** False in app builds made before push was added: they don't have the native plugin. */
export const nativePushAvailable = () =>
  Boolean((window as unknown as { Capacitor?: CapacitorPlugins }).Capacitor?.isPluginAvailable?.("PushNotifications"));

/** Asks iOS for this device's APNs token. Needs notification permission first. */
async function registerForPush(): Promise<string> {
  const { PushNotifications } = await import("@capacitor/push-notifications");
  let onToken!: (token: string) => void;
  let onError!: (err: Error) => void;
  const token = new Promise<string>((resolve, reject) => {
    onToken = resolve;
    onError = reject;
  });
  const handles = await Promise.all([
    PushNotifications.addListener("registration", ({ value }) => onToken(value)),
    PushNotifications.addListener("registrationError", ({ error }) => onError(new Error(error))),
  ]);
  const timer = setTimeout(() => onError(new Error("Apple didn't send a device token. Try again in a minute.")), 20_000);
  try {
    await PushNotifications.register();
    return await token;
  } finally {
    clearTimeout(timer);
    await Promise.all(handles.map((h) => h.remove()));
  }
}

async function saveToken(token: string) {
  await api.saveNativePushToken(token);
  localStorage.setItem(PUSH_TOKEN_KEY, token);
}

/** "Turn on for this device" in the app: asks permission, then registers this iPhone for pushes. */
export async function enableNativePush(): Promise<{ ok: boolean; message: string }> {
  if (!nativePushAvailable()) {
    return { ok: false, message: "Update Dad League from TestFlight to get notifications in the iPhone app." };
  }
  const config = await api.pushConfig();
  if (!config.nativeEnabled) return { ok: false, message: "Push notifications aren't set up on this server yet." };
  const { PushNotifications } = await import("@capacitor/push-notifications");
  let permission = await PushNotifications.checkPermissions();
  if (permission.receive === "prompt" || permission.receive === "prompt-with-rationale") {
    permission = await PushNotifications.requestPermissions();
  }
  if (permission.receive !== "granted") {
    return {
      ok: false,
      message: "Notifications are off for Dad League. Turn them on in your iPhone's Settings → Notifications → Dad League, then try again.",
    };
  }
  await saveToken(await registerForPush());
  return { ok: true, message: "Notifications are on for this iPhone." };
}

async function setUpNativePush(navigate: (path: string) => void) {
  if (!nativePushAvailable()) return;
  const { PushNotifications } = await import("@capacitor/push-notifications");
  // A tapped notification opens the page it's about (the server puts that path in `url`).
  await PushNotifications.addListener("pushNotificationActionPerformed", ({ notification }) => {
    const url = (notification.data as { url?: unknown } | undefined)?.url;
    navigate(typeof url === "string" ? safePath(url) : "/");
  });
  // iOS can hand out a new token (e.g. after a restore), so refresh it on every launch once permission is given.
  // Signed-out launches fail to save, which is fine: the token is saved again after signing in.
  const permission = await PushNotifications.checkPermissions();
  if (permission.receive !== "granted") return;
  await saveToken(await registerForPush()).catch(() => {});
}

/** On sign-out: stop this iPhone getting the signed-out person's notifications. */
export async function forgetNativePushToken() {
  const token = localStorage.getItem(PUSH_TOKEN_KEY);
  if (!token) return;
  localStorage.removeItem(PUSH_TOKEN_KEY);
  await api.deleteNativePushToken(token).catch(() => {});
}

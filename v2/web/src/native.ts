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

const safePath = (p: string | null | undefined) => (p && p.startsWith("/") && !p.startsWith("//") && !p.startsWith("/\\") ? p : "/");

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

/** Call once at startup in the app: finishes sign-ins that come back through the URL scheme. */
export async function setUpNativeApp() {
  const { App } = await import("@capacitor/app");
  await App.addListener("appUrlOpen", ({ url }) => void handleAppUrl(url));
  // If iOS closed the app while the user was signing in, the link arrives as the launch URL.
  const launch = await App.getLaunchUrl();
  if (launch?.url) void handleAppUrl(launch.url);
}

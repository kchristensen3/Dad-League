import { createPrivateKey, generateKeyPairSync } from "node:crypto";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { sql } from "../db/client.js";
import { randomBytes } from "node:crypto";
import { appleDisplayName, applePrivateKeyBytes, createNativeSignIn, nativeChallengeFor, signInWithProvider } from "../routes/auth.js";
import { TestUser, anonymous } from "./helpers.js";

afterAll(() => sql.end());

describe("Sign in with Apple", () => {
  it("advertises Apple when configured", async () => {
    const res = await anonymous("GET", "/auth/config");
    expect(await res.json()).toMatchObject({ apple: true, devLogin: true });
  });

  it("redirects to Apple with form_post and a cross-site-safe state cookie", async () => {
    const res = await anonymous("GET", "/auth/apple?returnTo=/join/ABCD2345");
    expect(res.status).toBe(302);
    const url = new URL(res.headers.get("location")!);
    expect(url.origin).toBe("https://appleid.apple.com");
    expect(url.searchParams.get("client_id")).toBe("app.dadleague.test");
    expect(url.searchParams.get("redirect_uri")).toBe("http://localhost:3000/auth/apple/callback");
    expect(url.searchParams.get("response_mode")).toBe("form_post");
    expect(url.searchParams.get("scope")).toBe("name email");
    const cookies = res.headers.getSetCookie().join("\n");
    expect(cookies).toMatch(/dl_apple_state=[^;]+;.*SameSite=None/);
    expect(cookies).toMatch(/dl_apple_state=[^;]+;.*Secure/);
  });

  it("accepts Apple's cross-site POST but rejects a bad state", async () => {
    const res = await anonymous("POST", "/auth/apple/callback", {
      headers: { origin: "https://appleid.apple.com", "content-type": "application/x-www-form-urlencoded", cookie: "dl_apple_state=expected" },
      body: new URLSearchParams({ code: "abc", state: "forged" }).toString(),
    });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/login?error=state");
  });

  it("sends a cancelled sign-in back to the login page quietly", async () => {
    const res = await anonymous("POST", "/auth/apple/callback", {
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ error: "user_cancelled_authorize", state: "x" }).toString(),
    });
    expect(res.headers.get("location")).toBe("/login");
  });

  it("still blocks other cross-origin writes", async () => {
    const res = await anonymous("POST", "/auth/logout", { headers: { origin: "https://appleid.apple.com" } });
    expect(res.status).toBe(403);
  });

  it("reads the .p8 key whether pasted with real or escaped newlines", () => {
    const pem = String(generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }));
    for (const variant of [pem, pem.replace(/\n/g, "\\n")]) {
      const key = createPrivateKey({ key: Buffer.from(applePrivateKeyBytes(variant)), format: "der", type: "pkcs8" });
      expect(key.asymmetricKeyDetails?.namedCurve).toBe("prime256v1");
    }
  });

  it("uses the name Apple sends once, and never shows a relay address as a name", () => {
    expect(appleDisplayName(JSON.stringify({ name: { firstName: "Jeff", lastName: "Smith" } }), "j@x.com")).toBe("Jeff Smith");
    expect(appleDisplayName(undefined, "abc123@privaterelay.appleid.com")).toBe("New member");
    expect(appleDisplayName("not json", "jeff@example.com")).toBe("jeff");
  });
});

describe("Google sign-in failures", () => {
  afterEach(() => vi.unstubAllGlobals());

  const callback = () =>
    anonymous("GET", "/auth/google/callback?code=c0de&state=s1", {
      headers: { cookie: "dl_oauth_state=s1; dl_oauth_verifier=v1; dl_return_to=/" },
    });

  it("sends trimmed credentials and the exact redirect URI to Google", async () => {
    let body = "";
    let auth = "";
    vi.stubGlobal("fetch", async (input: RequestInfo, init?: RequestInit) => {
      const req = new Request(input, init);
      body = await req.text();
      auth = req.headers.get("authorization") ?? "";
      return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
    });
    await callback();
    expect(new URLSearchParams(body).get("redirect_uri")).toBe("http://localhost:3000/auth/google/callback");
    const creds = Buffer.from(auth.replace(/^Basic /, ""), "base64").toString();
    expect(creds).toBe("test-client.apps.googleusercontent.com:test-secret");
  });

  it("tells the user Google rejected the app's settings when the secret is wrong", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: "invalid_client" }), { status: 401 }));
    const res = await callback();
    expect(res.headers.get("location")).toBe("/login?error=google_rejected");
    expect(log.mock.calls.flat().join(" ")).toMatch(/invalid_client.*GOOGLE_CLIENT_SECRET/s);
    log.mockRestore();
  });

  it("signs the user in when Google accepts", async () => {
    const payload = Buffer.from(
      JSON.stringify({ sub: `g-${Date.now()}`, email: `ok-${Date.now()}@example.com`, email_verified: true, name: "Pat" }),
    ).toString("base64url");
    const idToken = `eyJhbGciOiJub25lIn0.${payload}.sig`;
    vi.stubGlobal("fetch", async () =>
      new Response(JSON.stringify({ access_token: "a", token_type: "Bearer", expires_in: 3600, id_token: idToken }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const res = await callback();
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/");
    expect(res.headers.get("set-cookie")).toMatch(/dl_session=/);
  });
});

describe("account linking across providers", () => {
  it("links Apple to an existing Google account with the same email", async () => {
    const email = `linked-${Date.now()}@example.com`;
    const viaGoogle = await signInWithProvider({ provider: "google", sub: `g-${email}`, email, name: "Kyle" });
    const viaApple = await signInWithProvider({ provider: "apple", sub: `a-${email}`, email: email.toUpperCase(), name: "Other" });
    expect(viaApple.id).toBe(viaGoogle.id);
    expect(viaApple).toMatchObject({ name: "Kyle", googleSub: `g-${email}`, appleSub: `a-${email}` });
    // Next time Apple sends a different (relay) email, the Apple account id still finds the same person.
    const again = await signInWithProvider({ provider: "apple", sub: `a-${email}`, email: "zz@privaterelay.appleid.com", name: "x" });
    expect(again.id).toBe(viaGoogle.id);
  });

  it("keeps a Hide My Email Apple account separate", async () => {
    const google = await signInWithProvider({ provider: "google", sub: `g2-${Date.now()}`, email: `real-${Date.now()}@example.com`, name: "A" });
    const apple = await signInWithProvider({ provider: "apple", sub: `a2-${Date.now()}`, email: `r${Date.now()}@privaterelay.appleid.com`, name: "New member" });
    expect(apple.id).not.toBe(google.id);
  });
});

describe("signing in from the iPhone app", () => {
  afterEach(() => vi.unstubAllGlobals());

  const verifier = () => randomBytes(32).toString("base64url");
  const redeem = (body: unknown) =>
    anonymous("POST", "/auth/native/redeem", { headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const appUser = async () => {
    const email = `app-${randomBytes(4).toString("hex")}@example.com`;
    return signInWithProvider({ provider: "google", sub: `g-${email}`, email, name: "App Dad" });
  };

  it("remembers the app's challenge when the sign-in starts", async () => {
    const challenge = nativeChallengeFor(verifier());
    const google = await anonymous("GET", `/auth/google?returnTo=/leagues&nativeChallenge=${challenge}`);
    expect(google.headers.getSetCookie().join("\n")).toContain(`dl_native=${challenge}`);
    const apple = await anonymous("GET", `/auth/apple?nativeChallenge=${challenge}`);
    expect(apple.headers.getSetCookie().join("\n")).toMatch(new RegExp(`dl_native=${challenge};.*SameSite=None`));
    const junk = await anonymous("GET", "/auth/google?nativeChallenge=not-a-challenge");
    expect(junk.headers.getSetCookie().join("\n")).not.toContain("dl_native=");
  });

  it("hands the app a one-time code instead of a browser session when Google accepts", async () => {
    const payload = Buffer.from(
      JSON.stringify({ sub: `gn-${Date.now()}`, email: `native-${Date.now()}@example.com`, email_verified: true, name: "Pat" }),
    ).toString("base64url");
    vi.stubGlobal("fetch", async () =>
      new Response(JSON.stringify({ access_token: "a", token_type: "Bearer", expires_in: 3600, id_token: `eyJhbGciOiJub25lIn0.${payload}.sig` }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const v = verifier();
    const res = await anonymous("GET", "/auth/google/callback?code=c0de&state=s1", {
      headers: { cookie: `dl_oauth_state=s1; dl_oauth_verifier=v1; dl_return_to=/leagues; dl_native=${nativeChallengeFor(v)}` },
    });
    const location = new URL(res.headers.get("location")!);
    expect(location.protocol).toBe("com.kchristensen.dadleague:");
    expect(res.headers.getSetCookie().join("\n")).not.toMatch(/dl_session=[^;]/);

    const ok = await redeem({ code: location.searchParams.get("code"), verifier: v });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ returnTo: "/leagues" });
    const session = ok.headers.get("set-cookie")!.match(/dl_session=[^;]+/)![0];
    const me = await anonymous("GET", "/api/me", { headers: { cookie: session } });
    expect(me.status).toBe(200);
  });

  it("refuses a wrong verifier and burns the code", async () => {
    const user = await appUser();
    const v = verifier();
    const code = await createNativeSignIn(user.id, nativeChallengeFor(v), "/");
    expect((await redeem({ code, verifier: verifier() })).status).toBe(400);
    expect((await redeem({ code, verifier: v })).status).toBe(400);
  });

  it("works only once", async () => {
    const user = await appUser();
    const v = verifier();
    const code = await createNativeSignIn(user.id, nativeChallengeFor(v), "//evil.example");
    const first = await redeem({ code, verifier: v });
    expect(await first.json()).toEqual({ returnTo: "/" });
    expect((await redeem({ code, verifier: v })).status).toBe(400);
  });

  it("refuses an expired code", async () => {
    const user = await appUser();
    const v = verifier();
    const code = await createNativeSignIn(user.id, nativeChallengeFor(v), "/");
    const later = Date.now() + 4 * 60_000;
    vi.spyOn(Date, "now").mockReturnValue(later);
    const res = await redeem({ code, verifier: v });
    vi.restoreAllMocks();
    expect(res.status).toBe(400);
  });

  it("sends a cancelled Apple sign-in back into the app", async () => {
    const res = await anonymous("POST", "/auth/apple/callback", {
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: `dl_native=${nativeChallengeFor(verifier())}`,
      },
      body: new URLSearchParams({ error: "user_cancelled_authorize", state: "x" }).toString(),
    });
    expect(res.headers.get("location")).toBe("com.kchristensen.dadleague://signed-in?next=%2Flogin");
  });

  it("still signs browsers in normally", async () => {
    const user = await TestUser.create("Browser Dad");
    expect((await user.json("GET", "/api/me")).status).toBe(200);
  });
});

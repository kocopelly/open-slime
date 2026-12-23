import { describe, expect, it } from "vitest";
import {
  SignInError,
  SignInFlow,
  buildAuthorizeUrl,
  challengeFor,
  parseRedirect,
  type PendingSignIn,
  type PendingStore,
} from "./auth.js";
import { loadConfig } from "./config.js";
import { DRIVE_SCOPE, DriveError, WrongAccountError } from "./drive.js";

const cfg = { clientId: "client-id", redirectUri: "http://127.0.0.1:8766", accountEmail: "bot@example.com" };

function memoryPending(): PendingStore & { pending: PendingSignIn | null } {
  return {
    pending: null,
    async read() {
      return this.pending;
    },
    async write(pending) {
      this.pending = pending;
    },
    async clear() {
      this.pending = null;
    },
  };
}

function flow(exchange: (code: string, verifier: string) => Promise<void> = async () => {}) {
  const store = memoryPending();
  const clock = { now: 1_000 };
  const signIn = new SignInFlow(cfg, exchange, store, 60_000, () => clock.now);
  return { signIn, store, clock };
}

describe("sign-in link", () => {
  it("asks Google for a long-lived Drive login for the configured account", () => {
    const pending = { state: "state-1", codeVerifier: "verifier-1", createdAt: 0 };
    const url = new URL(buildAuthorizeUrl(cfg, pending));
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: "client-id",
      redirect_uri: "http://127.0.0.1:8766",
      response_type: "code",
      scope: DRIVE_SCOPE,
      access_type: "offline",
      prompt: "consent",
      login_hint: "bot@example.com",
      state: "state-1",
      code_challenge: challengeFor("verifier-1"),
      code_challenge_method: "S256",
    });
  });

  it("returns the same link while one is pending and a new one after it expires", async () => {
    const { signIn, clock } = flow();
    const first = await signIn.start();
    expect((await signIn.start()).url).toBe(first.url);
    clock.now += 60_001;
    expect(await signIn.isPending()).toBe(false);
    expect((await signIn.start()).url).not.toBe(first.url);
  });
});

describe("reading what was pasted back", () => {
  it("finds the code in a full address, in a sentence, and as a bare code", () => {
    expect(parseRedirect("http://127.0.0.1:8766/?state=s1&code=4%2F0Abc-def&scope=x")).toEqual({ code: "4/0Abc-def", state: "s1", error: null });
    expect(parseRedirect("here it is: http://127.0.0.1:8766/?code=abc123XYZ&state=s1.").state).toBe("s1");
    expect(parseRedirect("4/0AbcDEF-ghi_jkl").code).toBe("4/0AbcDEF-ghi_jkl");
    expect(parseRedirect("http://127.0.0.1:8766/?error=access_denied&state=s1").error).toBe("access_denied");
  });
});

describe("completing a sign-in", () => {
  it("exchanges the code with the stored verifier and clears the pending link", async () => {
    const seen: string[][] = [];
    const { signIn, store } = flow(async (code, verifier) => {
      seen.push([code, verifier]);
    });
    await signIn.start();
    const pending = store.pending as PendingSignIn;
    await signIn.complete(`http://127.0.0.1:8766/?code=the-code-123&state=${pending.state}`);
    expect(seen).toEqual([["the-code-123", pending.codeVerifier]]);
    expect(store.pending).toBeNull();
  });

  it("refuses an address from an older link", async () => {
    const { signIn } = flow();
    await signIn.start();
    await expect(signIn.complete("http://127.0.0.1:8766/?code=the-code-123&state=other")).rejects.toMatchObject({ code: "state_mismatch" });
  });

  it("refuses when no link is pending, when Google refused, and when no code is present", async () => {
    const none = flow();
    await expect(none.signIn.complete("code=abcdefgh")).rejects.toMatchObject({ code: "no_pending_sign_in" });
    const { signIn } = flow();
    await signIn.start();
    await expect(signIn.complete("http://127.0.0.1:8766/?error=access_denied")).rejects.toMatchObject({ code: "google_refused" });
    await expect(signIn.complete("no code here")).rejects.toMatchObject({ code: "invalid_request" });
    await expect(signIn.complete(42)).rejects.toBeInstanceOf(SignInError);
  });

  it("keeps the link usable after a wrong account or a rejected code", async () => {
    let failure: Error = new WrongAccountError("other@example.com", "bot@example.com");
    const { signIn, store } = flow(async () => {
      throw failure;
    });
    await signIn.start();
    await expect(signIn.complete("code=abcdefgh1")).rejects.toMatchObject({ code: "wrong_account" });
    failure = new DriveError(400, "invalid_grant", "Bad Request");
    await expect(signIn.complete("code=abcdefgh2")).rejects.toMatchObject({ code: "code_rejected" });
    expect(store.pending).not.toBeNull();
  });
});

describe("configuration", () => {
  it("starts unconfigured and names what is missing", () => {
    expect(loadConfig({})).toEqual({ configured: false, port: 3003, missing: ["DRIVE_CLIENT_ID", "DRIVE_CLIENT_SECRET", "DRIVE_ACCOUNT_EMAIL"] });
    expect(loadConfig({ DRIVE_CLIENT_ID: "id", DRIVE_CLIENT_SECRET: " ", DRIVE_ACCOUNT_EMAIL: "bot@example.com" })).toMatchObject({ configured: false, missing: ["DRIVE_CLIENT_SECRET"] });
  });

  it("loads defaults and lower-cases the account", () => {
    const loaded = loadConfig({ DRIVE_CLIENT_ID: "id", DRIVE_CLIENT_SECRET: "secret", DRIVE_ACCOUNT_EMAIL: "Bot@Example.com" });
    expect(loaded).toMatchObject({
      configured: true,
      cfg: { accountEmail: "bot@example.com", redirectUri: "http://127.0.0.1:8766", tokenFile: "/data/token.json", port: 3003, maxUploadBytes: 25 * 1024 * 1024 },
    });
    expect(() => loadConfig({ DRIVE_CLIENT_ID: "id", DRIVE_CLIENT_SECRET: "s", DRIVE_ACCOUNT_EMAIL: "not-an-email" })).toThrow();
    expect(() => loadConfig({ DRIVE_API_PORT: "abc" })).toThrow();
  });
});

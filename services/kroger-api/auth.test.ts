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
import { KrogerError } from "./kroger.js";

const cfg = { clientId: "app-id", redirectUri: "http://localhost:8765/callback", apiBase: "https://api.test" };
const HOUR = 60 * 60 * 1000;

class MemoryPending implements PendingStore {
  value: PendingSignIn | null = null;
  async read() {
    return this.value;
  }
  async write(pending: PendingSignIn) {
    this.value = pending;
  }
  async clear() {
    this.value = null;
  }
}

function setup(exchange: (code: string, verifier: string) => Promise<void> = async () => {}) {
  const clock = { now: 1_700_000_000_000 };
  const store = new MemoryPending();
  const exchanged: [string, string][] = [];
  const flow = new SignInFlow(
    cfg,
    async (code, verifier) => {
      exchanged.push([code, verifier]);
      await exchange(code, verifier);
    },
    store,
    24 * HOUR,
    () => clock.now,
  );
  return { clock, store, flow, exchanged };
}

async function codeOf(run: Promise<unknown>): Promise<string> {
  try {
    await run;
  } catch (err) {
    if (err instanceof SignInError) return err.code;
    throw err;
  }
  return "no_error";
}

describe("parseRedirect", () => {
  it.each([
    ["a full redirected address", "http://localhost:8765/callback?code=zWrT1Gkd&state=st-1", "zWrT1Gkd", "st-1"],
    ["an address inside a message", "here it is: http://localhost:8765/callback?state=st-1&code=zWrT1Gkd thanks", "zWrT1Gkd", "st-1"],
    ["trailing sentence punctuation", "http://localhost:8765/callback?state=st-1&code=zWrT1Gkd.", "zWrT1Gkd", "st-1"],
    ["an encoded value", "https://x.test/cb?code=a%2Fb%3D&state=s%20t", "a/b=", "s t"],
    ["only the query string", "code=zWrT1Gkd&state=st-1", "zWrT1Gkd", "st-1"],
    ["a bare code", "  zWrT1GkdshSadIowJW0Rm4w2kKhOzv1W ", "zWrT1GkdshSadIowJW0Rm4w2kKhOzv1W", null],
  ])("reads %s", (_name, input, code, state) => {
    expect(parseRedirect(input)).toEqual({ code, state, error: null });
  });

  it("reports a refusal and finds no code in ordinary text", () => {
    expect(parseRedirect("http://localhost:8765/callback?error=access_denied&state=st-1")).toEqual({
      code: null,
      state: "st-1",
      error: "access_denied",
    });
    expect(parseRedirect("I could not find the address").code).toBeNull();
    expect(parseRedirect("https://www.kroger.com/signin?barcode=123").code).toBeNull();
  });
});

describe("buildAuthorizeUrl", () => {
  it("requests only the cart scope with PKCE", () => {
    const pending = { state: "st-1", codeVerifier: "verifier", createdAt: 0 };
    const url = new URL(buildAuthorizeUrl(cfg, pending));
    expect(`${url.origin}${url.pathname}`).toBe("https://api.test/v1/connect/oauth2/authorize");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      scope: "cart.basic:write",
      response_type: "code",
      client_id: "app-id",
      redirect_uri: "http://localhost:8765/callback",
      state: "st-1",
      code_challenge: challengeFor("verifier"),
      code_challenge_method: "S256",
    });
    // RFC 7636 appendix B test vector.
    expect(challengeFor("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
  });
});

describe("SignInFlow", () => {
  it("issues a link and completes it with the stored verifier", async () => {
    const { flow, store, exchanged } = setup();
    const { url, expiresAt } = await flow.start();
    const state = new URL(url).searchParams.get("state");
    expect(expiresAt).toBe(new Date(1_700_000_000_000 + 24 * HOUR).toISOString());
    expect(await flow.isPending()).toBe(true);

    await flow.complete(`http://localhost:8765/callback?code=the-code&state=${state}`);
    expect(exchanged.map(([code]) => code)).toEqual(["the-code"]);
    // The verifier sent to Kroger is the one the link's challenge was derived from.
    expect(new URL(url).searchParams.get("code_challenge")).toBe(challengeFor(exchanged[0][1]));
    expect(store.value).toBeNull();
    expect(await flow.isPending()).toBe(false);
  });

  it("returns the same link while one is pending and a new one after it expires", async () => {
    const { flow, clock } = setup();
    const first = await flow.start();
    clock.now += 23 * HOUR;
    expect((await flow.start()).url).toBe(first.url);
    clock.now += 2 * HOUR;
    expect(await flow.isPending()).toBe(false);
    expect((await flow.start()).url).not.toBe(first.url);
  });

  it("accepts a bare code but rejects an address from another link", async () => {
    const { flow, exchanged } = setup();
    await flow.start();
    expect(await codeOf(flow.complete("http://localhost:8765/callback?code=c&state=other"))).toBe("state_mismatch");
    expect(exchanged).toEqual([]);
    await flow.complete("zWrT1GkdshSadIowJW0Rm4w2kKhOzv1W");
    expect(exchanged[0][0]).toBe("zWrT1GkdshSadIowJW0Rm4w2kKhOzv1W");
  });

  it("explains each failure without calling Kroger", async () => {
    const { flow, exchanged } = setup();
    expect(await codeOf(flow.complete("code=abc12345"))).toBe("no_pending_sign_in");
    await flow.start();
    expect(await codeOf(flow.complete(undefined))).toBe("invalid_request");
    expect(await codeOf(flow.complete("   "))).toBe("invalid_request");
    expect(await codeOf(flow.complete("no address here"))).toBe("invalid_request");
    expect(await codeOf(flow.complete("http://localhost:8765/callback?error=access_denied"))).toBe("kroger_refused");
    expect(exchanged).toEqual([]);
  });

  it("keeps the link usable when Kroger rejects a code", async () => {
    let attempts = 0;
    const { flow } = setup(async () => {
      attempts += 1;
      if (attempts === 1) throw new KrogerError(400, "invalid_grant", "expired");
    });
    const { url } = await flow.start();
    expect(await codeOf(flow.complete("code=expired1"))).toBe("code_rejected");
    expect((await flow.start()).url).toBe(url);
    await flow.complete("code=fresh123");
    expect(await flow.isPending()).toBe(false);
  });

  it("passes an upstream outage through and keeps the link", async () => {
    const { flow } = setup(async () => {
      throw new KrogerError(503, "http_503", "down");
    });
    await flow.start();
    await expect(flow.complete("code=abc12345")).rejects.toBeInstanceOf(KrogerError);
    expect(await flow.isPending()).toBe(true);
  });
});

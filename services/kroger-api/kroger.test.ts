import { describe, expect, it } from "vitest";
import {
  ConsentRequiredError,
  KrogerClient,
  KrogerError,
  mapProduct,
  type StoredToken,
  type TokenStore,
} from "./kroger.js";

const cfg = {
  clientId: "app-id",
  clientSecret: "app-secret",
  locationId: "01400999",
  redirectUri: "http://localhost:8765/callback",
  apiBase: "https://api.test",
};

type Call = { url: string; method: string; auth: string | null; body: string | null };
type Handler = (call: Call) => Response | Promise<Response>;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

class MemoryStore implements TokenStore {
  writes: StoredToken[] = [];
  failWrites = false;
  constructor(public token: StoredToken | null) {}
  async read() {
    return this.token;
  }
  async write(token: StoredToken) {
    if (this.failWrites) throw new Error("disk full");
    this.token = token;
    this.writes.push(token);
  }
}

function setup(handler: Handler, stored: string | null = "refresh-1") {
  const calls: Call[] = [];
  const clock = { now: 1_700_000_000_000 };
  const store = new MemoryStore(stored ? { refreshToken: stored, issuedAt: "earlier" } : null);
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? "GET",
      auth: new Headers(init?.headers).get("Authorization"),
      body: typeof init?.body === "string" ? init.body : null,
    };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  const client = new KrogerClient(cfg, store, fetchImpl, () => clock.now);
  const tokenCalls = () => calls.filter((call) => call.url.endsWith("/oauth2/token"));
  return { calls, clock, store, client, tokenCalls };
}

/** Token endpoint that issues numbered tokens and rotates the refresh token. */
function tokenEndpoint() {
  let issued = 0;
  return (call: Call): Response => {
    issued += 1;
    const grant = new URLSearchParams(call.body ?? "").get("grant_type");
    return json({
      access_token: `${grant}-access-${issued}`,
      expires_in: 1800,
      ...(grant === "client_credentials" ? {} : { refresh_token: `refresh-${issued + 1}` }),
    });
  };
}

describe("mapProduct", () => {
  it("keeps the fields the agent needs from Kroger's response shape", () => {
    const product = mapProduct({
      productId: "0001111040101",
      upc: "0001111040101",
      description: "Kroger® Vitamin D Whole Milk Gallon",
      brand: "Kroger",
      aisleLocations: [{ description: "DAIRY" }],
      items: [
        {
          size: "1 gal",
          soldBy: "UNIT",
          price: { regular: 3.29, promo: 2.99 },
          inventory: { stockLevel: "LOW" },
          fulfillment: { curbside: true, delivery: true, inStore: true, shipToHome: false },
        },
      ],
    });
    expect(product).toEqual({
      upc: "0001111040101",
      description: "Kroger® Vitamin D Whole Milk Gallon",
      brand: "Kroger",
      size: "1 gal",
      soldBy: "UNIT",
      price: 2.99,
      regularPrice: 3.29,
      promoPrice: 2.99,
      stockLevel: "LOW",
      pickup: true,
      aisle: "DAIRY",
    });
  });

  it("treats a zero promo as no promo and tolerates missing fields", () => {
    const product = mapProduct({ productId: "0001111040101", items: [{ price: { regular: 3.29, promo: 0 } }] });
    expect(product).toMatchObject({ price: 3.29, promoPrice: null, stockLevel: null, pickup: false });
    expect(mapProduct({ description: "no id" })).toBeNull();
  });
});

describe("KrogerClient product search", () => {
  it("pins the store and the curbside filter, and reuses the app token", async () => {
    const token = tokenEndpoint();
    const { client, calls, tokenCalls } = setup((call) =>
      call.url.endsWith("/oauth2/token") ? token(call) : json({ data: [{ upc: "0001111040101" }] }),
    );
    await client.searchProducts("whole milk", 5);
    await client.searchProducts("eggs", 5, 10);

    expect(tokenCalls()).toHaveLength(1);
    expect(tokenCalls()[0].auth).toBe(`Basic ${Buffer.from("app-id:app-secret").toString("base64")}`);
    const search = new URL(calls[1].url).searchParams;
    expect(search.get("filter.term")).toBe("whole milk");
    expect(search.get("filter.locationId")).toBe("01400999");
    expect(search.get("filter.fulfillment")).toBe("csp");
    expect(search.get("filter.limit")).toBe("5");
    expect(search.has("filter.start")).toBe(false);
    expect(new URL(calls[2].url).searchParams.get("filter.start")).toBe("10");
  });

  it("fetches a new app token once the cached one is near expiry", async () => {
    const token = tokenEndpoint();
    const { client, clock, tokenCalls } = setup((call) =>
      call.url.endsWith("/oauth2/token") ? token(call) : json({ data: [] }),
    );
    await client.searchProducts("milk", 1);
    clock.now += 29.5 * 60 * 1000;
    await client.searchProducts("milk", 1);
    expect(tokenCalls()).toHaveLength(2);
  });

  it("returns null for an unknown product and surfaces Kroger's error code", async () => {
    const token = tokenEndpoint();
    const { client } = setup((call) => {
      if (call.url.endsWith("/oauth2/token")) return token(call);
      if (call.url.includes("/products/")) return new Response(null, { status: 404 });
      return json({ errors: { code: "PRODUCT-2011-400", reason: "bad term" } }, 400);
    });
    expect(await client.getProduct("9999999999999")).toBeNull();
    await expect(client.searchProducts("milk", 1)).rejects.toMatchObject({
      status: 400,
      code: "PRODUCT-2011-400",
      message: "bad term",
    });
  });
});

describe("KrogerClient cart", () => {
  it("forces PICKUP and stores the rotated refresh token before using the access token", async () => {
    const token = tokenEndpoint();
    const { client, calls, store } = setup((call) => {
      if (call.url.endsWith("/oauth2/token")) return token(call);
      // The rotated token must already be on disk when the cart call goes out.
      expect(store.token?.refreshToken).toBe("refresh-2");
      return new Response(null, { status: 204 });
    });
    await client.addToCart([{ upc: "0001111040101", quantity: 2 }]);

    expect(new URLSearchParams(calls[0].body ?? "").get("refresh_token")).toBe("refresh-1");
    expect(calls[1].method).toBe("PUT");
    expect(calls[1].url).toBe("https://api.test/v1/cart/add");
    expect(calls[1].auth).toBe("Bearer refresh_token-access-1");
    expect(JSON.parse(calls[1].body ?? "")).toEqual({
      items: [{ upc: "0001111040101", quantity: 2, modality: "PICKUP" }],
    });
  });

  it("refreshes once for concurrent calls", async () => {
    const token = tokenEndpoint();
    const { client, tokenCalls } = setup((call) =>
      call.url.endsWith("/oauth2/token") ? token(call) : new Response(null, { status: 204 }),
    );
    await Promise.all([
      client.addToCart([{ upc: "0001111040101", quantity: 1 }]),
      client.addToCart([{ upc: "0001111060903", quantity: 1 }]),
    ]);
    expect(tokenCalls()).toHaveLength(1);
  });

  it("retries once with a new token after a 401", async () => {
    const token = tokenEndpoint();
    let cartCalls = 0;
    const { client, tokenCalls, store } = setup((call) => {
      if (call.url.endsWith("/oauth2/token")) return token(call);
      cartCalls += 1;
      return cartCalls === 1 ? json({ error: "invalid_token" }, 401) : new Response(null, { status: 204 });
    });
    await client.addToCart([{ upc: "0001111040101", quantity: 1 }]);
    expect(cartCalls).toBe(2);
    expect(tokenCalls()).toHaveLength(2);
    expect(store.token?.refreshToken).toBe("refresh-3");
  });

  it("requires consent when no token is stored, without calling Kroger", async () => {
    const { client, calls } = setup(() => json({}), null);
    await expect(client.addToCart([{ upc: "0001111040101", quantity: 1 }])).rejects.toBeInstanceOf(
      ConsentRequiredError,
    );
    expect(calls).toHaveLength(0);
    expect(await client.consentStatus()).toBe("missing");
  });

  it("stops sending a refresh token Kroger rejected until a new one is stored", async () => {
    let reject = true;
    const token = tokenEndpoint();
    const { client, tokenCalls, store } = setup((call) => {
      if (!call.url.endsWith("/oauth2/token")) return new Response(null, { status: 204 });
      return reject ? json({ error: "invalid_grant", error_description: "expired" }, 400) : token(call);
    });
    const add = () => client.addToCart([{ upc: "0001111040101", quantity: 1 }]);

    await expect(add()).rejects.toBeInstanceOf(ConsentRequiredError);
    await expect(add()).rejects.toBeInstanceOf(ConsentRequiredError);
    expect(tokenCalls()).toHaveLength(1);
    expect(await client.consentStatus()).toBe("consent_required");

    // The consent command writes a new token; the running service picks it up.
    reject = false;
    store.token = { refreshToken: "refresh-new", issuedAt: "now" };
    await add();
    expect(await client.consentStatus()).toBe("ok");
  });

  it("does not treat an upstream outage as lost consent", async () => {
    const { client } = setup((call) =>
      call.url.endsWith("/oauth2/token") ? json({ error: "server_error" }, 503) : json({}),
    );
    await expect(client.addToCart([{ upc: "0001111040101", quantity: 1 }])).rejects.toBeInstanceOf(KrogerError);
    expect(await client.consentStatus()).toBe("ok");
  });

  it("keeps a rotated token in memory when it cannot be written", async () => {
    const token = tokenEndpoint();
    const { client, clock, store, tokenCalls } = setup((call) =>
      call.url.endsWith("/oauth2/token") ? token(call) : new Response(null, { status: 204 }),
    );
    store.failWrites = true;
    await client.addToCart([{ upc: "0001111040101", quantity: 1 }]);
    expect(store.token?.refreshToken).toBe("refresh-1");

    clock.now += 31 * 60 * 1000;
    store.failWrites = false;
    await client.addToCart([{ upc: "0001111040101", quantity: 1 }]);
    // The second refresh used the rotated token, not the stale one on disk.
    expect(new URLSearchParams(tokenCalls()[1].body ?? "").get("refresh_token")).toBe("refresh-2");
    expect(store.token?.refreshToken).toBe("refresh-3");
  });
});

describe("KrogerClient consent and keepalive", () => {
  it("exchanges an authorization code with PKCE and stores only the refresh token", async () => {
    const token = tokenEndpoint();
    const { client, calls, store } = setup(token, null);
    await client.exchangeCode("auth-code", "verifier");
    const body = new URLSearchParams(calls[0].body ?? "");
    expect(Object.fromEntries(body)).toEqual({
      grant_type: "authorization_code",
      code: "auth-code",
      redirect_uri: "http://localhost:8765/callback",
      code_verifier: "verifier",
    });
    expect(store.token?.refreshToken).toBe("refresh-2");
    expect(JSON.stringify(store.token)).not.toContain("access");
  });

  it("uses the access token from a completed sign-in and clears a prior rejection", async () => {
    let reject = true;
    const token = tokenEndpoint();
    const { client, tokenCalls, calls } = setup((call) => {
      if (!call.url.endsWith("/oauth2/token")) return new Response(null, { status: 204 });
      const grant = new URLSearchParams(call.body ?? "").get("grant_type");
      return reject && grant === "refresh_token" ? json({ error: "invalid_grant" }, 400) : token(call);
    });
    await expect(client.addToCart([{ upc: "0001111040101", quantity: 1 }])).rejects.toBeInstanceOf(
      ConsentRequiredError,
    );
    expect(await client.consentStatus()).toBe("consent_required");

    reject = false;
    await client.exchangeCode("auth-code", "verifier");
    expect(await client.consentStatus()).toBe("ok");
    await client.addToCart([{ upc: "0001111040101", quantity: 1 }]);
    // No extra refresh: the cart call used the token issued with the code.
    expect(tokenCalls()).toHaveLength(2);
    expect(calls.at(-1)?.auth).toBe("Bearer authorization_code-access-1");
  });

  it("drops the cached shopper token when another process stores a new sign-in", async () => {
    const token = tokenEndpoint();
    const { client, store, tokenCalls, calls } = setup((call) =>
      call.url.endsWith("/oauth2/token") ? token(call) : new Response(null, { status: 204 }),
    );
    await client.addToCart([{ upc: "0001111040101", quantity: 1 }]);
    await client.addToCart([{ upc: "0001111040101", quantity: 1 }]);
    expect(tokenCalls()).toHaveLength(1);

    // The host sign-in command wrote a token for a different Kroger account.
    store.token = { refreshToken: "other-account", issuedAt: "now" };
    await client.addToCart([{ upc: "0001111040101", quantity: 1 }]);
    expect(tokenCalls()).toHaveLength(2);
    expect(new URLSearchParams(tokenCalls()[1].body ?? "").get("refresh_token")).toBe("other-account");
    expect(calls.at(-1)?.auth).toBe("Bearer refresh_token-access-2");
  });

  it("verifyConsent proves the token by refreshing it", async () => {
    const token = tokenEndpoint();
    const healthy = setup(token);
    expect(await healthy.client.verifyConsent()).toBe("ok");
    expect(healthy.tokenCalls()).toHaveLength(1);

    const dead = setup(() => json({ error: "invalid_grant" }, 400));
    expect(await dead.client.verifyConsent()).toBe("consent_required");

    const never = setup(token, null);
    expect(await never.client.verifyConsent()).toBe("missing");
    expect(never.calls).toHaveLength(0);

    const outage = setup(() => json({ error: "server_error" }, 503));
    await expect(outage.client.verifyConsent()).rejects.toBeInstanceOf(KrogerError);
  });

  it("keepAlive refreshes when authorized and does nothing otherwise", async () => {
    const token = tokenEndpoint();
    const authorized = setup(token);
    await authorized.client.keepAlive();
    await authorized.client.keepAlive();
    expect(authorized.tokenCalls()).toHaveLength(2);
    expect(authorized.store.token?.refreshToken).toBe("refresh-3");

    const unauthorized = setup(token, null);
    await unauthorized.client.keepAlive();
    expect(unauthorized.calls).toHaveLength(0);
  });
});

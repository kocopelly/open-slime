import { describe, expect, it } from "vitest";
import { createApp, type KrogerApi, type SignInApi } from "./app.js";
import { SignInError } from "./auth.js";
import type { Caps } from "./config.js";
import { ConsentRequiredError, KrogerError, type CartItem, type Product } from "./kroger.js";
import { CartLedger } from "./policy.js";

const caps: Caps = { maxQtyPerLine: 12, maxLinesPerRequest: 40, maxUnitsPerDay: 150, mirrorTtlMs: 3_600_000 };
const MILK = "0001111040101";
const EGGS = "0001111060903";

function product(upc: string, overrides: Partial<Product> = {}): Product {
  return {
    upc,
    description: `item ${upc}`,
    brand: "Kroger",
    size: "1 gal",
    soldBy: "UNIT",
    price: 3.29,
    regularPrice: 3.29,
    promoPrice: null,
    stockLevel: "HIGH",
    pickup: true,
    aisle: "DAIRY",
    ...overrides,
  };
}

function setup(overrides: Partial<KrogerApi> = {}, signInOverrides: Partial<SignInApi> = {}) {
  const added: CartItem[][] = [];
  const completed: unknown[] = [];
  const signIn: SignInApi = {
    start: async () => ({ url: "https://api.test/authorize?state=abc", expiresAt: "2030-01-01T00:00:00.000Z" }),
    complete: async (input) => {
      completed.push(input);
    },
    isPending: async () => false,
    ...signInOverrides,
  };
  const lookups: string[] = [];
  const client: KrogerApi = {
    searchProducts: async () => [product(MILK)],
    getProduct: async (upc) => {
      lookups.push(upc);
      return product(upc);
    },
    addToCart: async (items) => {
      added.push(items);
    },
    consentStatus: async () => "ok",
    verifyConsent: async () => "ok",
    ...overrides,
  };
  const app = createApp({
    cfg: { locationId: "01400999", caps, redirectUri: "http://localhost:8765/callback" },
    client,
    signIn,
    ledger: new CartLedger(caps),
    getStore: () => ({ locationId: "01400999", name: "Kroger - Example Store", address: "1 Example St" }),
  });
  const post = (path: string, body: unknown) =>
    app.request(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  return { app, post, added, lookups, completed };
}

describe("GET /health", () => {
  it("reports the store, shopper state and caps", async () => {
    const res = await setup().app.request("/health");
    expect(await res.json()).toEqual({
      ok: true,
      store: { locationId: "01400999", name: "Kroger - Example Store", address: "1 Example St" },
      shopper: "ok",
      signInPending: false,
      caps: { maxQtyPerLine: 12, maxLinesPerRequest: 40, maxUnitsPerDay: 150 },
      unitsRemainingToday: 150,
    });
  });
});

describe("GET /products", () => {
  it("validates the query before calling Kroger", async () => {
    let searched = 0;
    const { app } = setup({
      searchProducts: async () => {
        searched += 1;
        return [];
      },
    });
    for (const path of [
      "/products",
      "/products?q=ab",
      "/products?q=one two three four five six seven eight nine",
      "/products?q=milk&limit=21",
      "/products?q=milk&limit=abc",
      "/products?q=milk&start=-1",
    ]) {
      const res = await app.request(path);
      expect(res.status, path).toBe(400);
    }
    expect(searched).toBe(0);
  });

  it("passes the normalized term and defaults through", async () => {
    const seen: unknown[] = [];
    const { app } = setup({
      searchProducts: async (...args) => {
        seen.push(args);
        return [product(MILK)];
      },
    });
    const res = await app.request("/products?q=%20whole%20%20milk%20");
    expect(res.status).toBe(200);
    expect(seen).toEqual([["whole milk", 8, 0]]);
    expect((await res.json()).products[0].upc).toBe(MILK);
  });

  it("returns 404 for a product the store does not carry", async () => {
    const { app } = setup({ getProduct: async () => null });
    expect((await app.request(`/products/${MILK}`)).status).toBe(404);
    expect((await app.request("/products/123")).status).toBe(400);
  });
});

describe("POST /cart/add", () => {
  it("adds lines, mirrors them with prices, and returns the checkout link", async () => {
    const { post, added, app } = setup();
    const res = await post("/cart/add", { items: [{ upc: MILK, quantity: 2 }, { upc: EGGS, quantity: 1 }] });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(added).toEqual([[{ upc: MILK, quantity: 2 }, { upc: EGGS, quantity: 1 }]]);
    expect(body.warnings).toEqual([]);
    expect(body.checkoutUrl).toBe("https://www.kroger.com/cart");
    expect(body.cart.estimatedTotal).toBe(9.87);

    const cart = await (await app.request("/cart")).json();
    expect(cart.lines.map((line: { upc: string; quantity: number }) => [line.upc, line.quantity])).toEqual([
      [MILK, 2],
      [EGGS, 1],
    ]);
  });

  it("uses products seen in a search instead of looking them up again", async () => {
    const { app, post, lookups } = setup();
    await app.request("/products?q=milk");
    await post("/cart/add", { items: [{ upc: MILK, quantity: 1 }] });
    expect(lookups).toEqual([]);
  });

  it("warns about stock and pickup listing without blocking the add", async () => {
    const { post, added } = setup({
      getProduct: async (upc) =>
        product(upc, upc === MILK ? { stockLevel: "TEMPORARILY_OUT_OF_STOCK" } : { pickup: false, stockLevel: "LOW" }),
    });
    const res = await post("/cart/add", { items: [{ upc: MILK, quantity: 1 }, { upc: EGGS, quantity: 1 }] });
    expect((await res.json()).warnings).toEqual([
      { upc: MILK, warning: "out_of_stock" },
      { upc: EGGS, warning: "not_listed_for_pickup" },
      { upc: EGGS, warning: "low_stock" },
    ]);
    expect(added).toHaveLength(1);
  });

  it("rejects a product the store does not carry and adds nothing", async () => {
    const { post, added } = setup({ getProduct: async () => null });
    const res = await post("/cart/add", { items: [{ upc: MILK, quantity: 1 }] });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("unknown_product");
    expect(added).toEqual([]);
  });

  it("still adds when the product lookup itself fails", async () => {
    const { post, added } = setup({
      getProduct: async () => {
        throw new KrogerError(503, "http_503", "down");
      },
    });
    const res = await post("/cart/add", { items: [{ upc: MILK, quantity: 1 }] });
    expect((await res.json()).warnings).toEqual([{ upc: MILK, warning: "lookup_failed" }]);
    expect(added).toHaveLength(1);
  });

  it("rejects policy violations and malformed bodies with 400", async () => {
    const { post, added } = setup();
    expect((await post("/cart/add", { items: [{ upc: MILK, quantity: 13 }] })).status).toBe(400);
    expect((await post("/cart/add", "not json")).status).toBe(400);
    expect(added).toEqual([]);
  });

  it("does not record lines Kroger refused", async () => {
    const { app, post } = setup({
      addToCart: async () => {
        throw new KrogerError(400, "Invalid.UPC", "bad upc");
      },
    });
    const res = await post("/cart/add", { items: [{ upc: MILK, quantity: 1 }] });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "kroger_error", code: "Invalid.UPC", message: "bad upc" });
    expect((await (await app.request("/cart")).json()).lines).toEqual([]);
  });

  it("maps missing consent to 503 and upstream failures to 502", async () => {
    const noConsent = setup({
      addToCart: async () => {
        throw new ConsentRequiredError();
      },
    });
    const res = await noConsent.post("/cart/add", { items: [{ upc: MILK, quantity: 1 }] });
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe("consent_required");

    const outage = setup({
      addToCart: async () => {
        throw new KrogerError(500, "http_500", "boom");
      },
    });
    expect((await outage.post("/cart/add", { items: [{ upc: MILK, quantity: 1 }] })).status).toBe(502);
  });

  it("serializes concurrent adds so the line cap holds", async () => {
    const { post } = setup();
    const results = await Promise.all([
      post("/cart/add", { items: [{ upc: MILK, quantity: 8 }] }),
      post("/cart/add", { items: [{ upc: MILK, quantity: 8 }] }),
    ]);
    expect(results.map((res) => res.status).sort()).toEqual([200, 400]);
  });

  it("supports a reduction and a reset", async () => {
    const { app, post, added } = setup();
    await post("/cart/add", { items: [{ upc: MILK, quantity: 3 }] });
    const reduce = await post("/cart/add", { items: [{ upc: MILK, quantity: -1 }] });
    expect(reduce.status).toBe(200);
    expect(added[1]).toEqual([{ upc: MILK, quantity: -1 }]);
    expect((await reduce.json()).cart.lines[0].quantity).toBe(2);

    expect((await post("/cart/reset", {})).status).toBe(200);
    expect((await (await app.request("/cart")).json()).lines).toEqual([]);
  });
});

describe("POST /auth/start", () => {
  it("returns the sign-in link when the shopper is not signed in", async () => {
    for (const status of ["missing", "consent_required"] as const) {
      const { post } = setup({ verifyConsent: async () => status });
      const res = await post("/auth/start", {});
      expect(res.status, status).toBe(200);
      expect(await res.json()).toEqual({
        ok: true,
        url: "https://api.test/authorize?state=abc",
        expiresAt: "2030-01-01T00:00:00.000Z",
        redirectUri: "http://localhost:8765/callback",
      });
    }
  });

  it("refuses to replace a working sign-in unless asked to", async () => {
    let started = 0;
    const { post } = setup(
      {},
      {
        start: async () => {
          started += 1;
          return { url: "u", expiresAt: "e" };
        },
      },
    );
    const refused = await post("/auth/start", {});
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toBe("already_signed_in");
    expect((await post("/auth/start", "not json")).status).toBe(409);
    expect(started).toBe(0);

    expect((await post("/auth/start", { replace: true })).status).toBe(200);
    expect(started).toBe(1);
  });

  it("reports an upstream failure instead of guessing the sign-in state", async () => {
    const { post } = setup({
      verifyConsent: async () => {
        throw new KrogerError(503, "http_503", "down");
      },
    });
    expect((await post("/auth/start", {})).status).toBe(502);
  });
});

describe("POST /auth/complete", () => {
  it("passes the pasted address through and reports the shopper state", async () => {
    const { post, completed } = setup();
    const res = await post("/auth/complete", { redirect: "http://localhost:8765/callback?code=abc&state=s" });
    expect(await res.json()).toEqual({ ok: true, shopper: "ok" });
    await post("/auth/complete", { url: "from-url-key" });
    await post("/auth/complete", { code: "from-code-key" });
    expect(completed).toEqual(["http://localhost:8765/callback?code=abc&state=s", "from-url-key", "from-code-key"]);
  });

  it("maps sign-in errors to 400 with their code", async () => {
    const { post } = setup(
      {},
      {
        complete: async () => {
          throw new SignInError("code_rejected", "expired");
        },
      },
    );
    const res = await post("/auth/complete", { redirect: "x" });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "code_rejected", message: "expired" });
  });
});

describe("unknown routes", () => {
  it("return a JSON 404 and expose no token or checkout routes", async () => {
    const { app } = setup();
    for (const path of ["/auth", "/callback", "/token", "/auth/token", "/cart/checkout"]) {
      expect((await app.request(path)).status, path).toBe(404);
    }
  });
});

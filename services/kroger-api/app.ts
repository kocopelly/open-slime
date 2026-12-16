import { Hono } from "hono";
import { SignInError } from "./auth.js";
import type { Config } from "./config.js";
import {
  ConsentRequiredError,
  KrogerError,
  type CartItem,
  type Product,
  type StoreInfo,
} from "./kroger.js";
import { CartLedger, PolicyError } from "./policy.js";

/** The parts of KrogerClient the HTTP layer uses. */
export interface KrogerApi {
  searchProducts(term: string, limit: number, start?: number): Promise<Product[]>;
  getProduct(upc: string): Promise<Product | null>;
  addToCart(items: CartItem[]): Promise<void>;
  consentStatus(): Promise<"ok" | "missing" | "consent_required">;
  verifyConsent(): Promise<"ok" | "missing" | "consent_required">;
}

/** The parts of SignInFlow the HTTP layer uses. */
export interface SignInApi {
  start(): Promise<{ url: string; expiresAt: string }>;
  complete(input: unknown): Promise<void>;
  isPending(): Promise<boolean>;
}

export type AppDeps = {
  cfg: Pick<Config, "locationId" | "caps" | "redirectUri">;
  client: KrogerApi;
  signIn: SignInApi;
  ledger: CartLedger;
  getStore?: () => StoreInfo | null;
};

type Warning = { upc: string; warning: "out_of_stock" | "low_stock" | "not_listed_for_pickup" | "lookup_failed" };

const CHECKOUT_URL = "https://www.kroger.com/cart";
const PRODUCT_CACHE_MAX = 500;
const UPC_PATTERN = /^\d{13}$/;

function intParam(raw: string | undefined, fallback: number, min: number, max: number, name: string) {
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new PolicyError("invalid_request", `${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

export function createApp({ cfg, client, signIn, ledger, getStore }: AppDeps): Hono {
  const app = new Hono();

  // Products seen recently, so cart lines can carry a description and price.
  const productCache = new Map<string, Product>();
  const remember = (product: Product) => {
    productCache.delete(product.upc);
    productCache.set(product.upc, product);
    if (productCache.size > PRODUCT_CACHE_MAX) {
      productCache.delete(productCache.keys().next().value as string);
    }
  };

  // Cart writes run one at a time so two requests cannot both pass the caps.
  let cartQueue: Promise<unknown> = Promise.resolve();
  const serialized = <T>(task: () => Promise<T>): Promise<T> => {
    const run = cartQueue.then(task, task);
    cartQueue = run.catch(() => undefined);
    return run;
  };

  app.get("/health", async (c) => {
    const snapshot = ledger.snapshot();
    return c.json({
      ok: true,
      store: getStore?.() ?? { locationId: cfg.locationId },
      shopper: await client.consentStatus(),
      signInPending: await signIn.isPending(),
      caps: {
        maxQtyPerLine: cfg.caps.maxQtyPerLine,
        maxLinesPerRequest: cfg.caps.maxLinesPerRequest,
        maxUnitsPerDay: cfg.caps.maxUnitsPerDay,
      },
      unitsRemainingToday: snapshot.unitsRemainingToday,
    });
  });

  app.get("/products", async (c) => {
    const term = (c.req.query("q") ?? "").trim().replace(/\s+/g, " ");
    // Kroger rejects terms under 3 characters or over 8 words.
    if (term.length < 3 || term.length > 100 || term.split(" ").length > 8) {
      throw new PolicyError("invalid_request", "q must be 3-100 characters and at most 8 words");
    }
    const limit = intParam(c.req.query("limit"), 8, 1, 20, "limit");
    const start = intParam(c.req.query("start"), 0, 0, 250, "start");
    const products = await client.searchProducts(term, limit, start);
    products.forEach(remember);
    return c.json({ products });
  });

  app.get("/products/:upc", async (c) => {
    const upc = c.req.param("upc");
    if (!UPC_PATTERN.test(upc)) throw new PolicyError("invalid_upc", "upc must be a 13-digit string");
    const product = await client.getProduct(upc);
    if (!product) return c.json({ error: "not_found", message: `No product ${upc} at this store` }, 404);
    remember(product);
    return c.json({ product });
  });

  app.post("/cart/add", async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    return serialized(async () => {
      const items = ledger.validate(body);
      const warnings: Warning[] = [];

      for (const { upc, quantity } of items) {
        if (quantity < 0) continue;
        let product = productCache.get(upc) ?? null;
        if (!product) {
          try {
            product = await client.getProduct(upc);
          } catch {
            // A failed lookup must not block the add; Kroger still validates the UPC.
            warnings.push({ upc, warning: "lookup_failed" });
            continue;
          }
          if (!product) {
            throw new PolicyError("unknown_product", `No product ${upc} at this store`);
          }
          remember(product);
        }
        if (!product.pickup) warnings.push({ upc, warning: "not_listed_for_pickup" });
        if (product.stockLevel === "TEMPORARILY_OUT_OF_STOCK") warnings.push({ upc, warning: "out_of_stock" });
        else if (product.stockLevel === "LOW") warnings.push({ upc, warning: "low_stock" });
      }

      await client.addToCart(items);
      ledger.record(items, productCache);
      return c.json({ ok: true, added: items, warnings, cart: ledger.snapshot(), checkoutUrl: CHECKOUT_URL });
    });
  });

  app.get("/cart", (c) =>
    c.json({
      ...ledger.snapshot(),
      note: "Mirror of what this service added since the last reset. Kroger's API cannot read the real cart.",
      checkoutUrl: CHECKOUT_URL,
    }),
  );

  app.post("/cart/reset", (c) => {
    ledger.reset();
    return c.json({ ok: true });
  });

  // Sign-in is relayed by the agent: it sends the link out and posts the redirected
  // address back. The shopper never needs access to this machine.
  app.post("/auth/start", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { replace?: unknown } | null;
    // A working sign-in is only replaced on request, so a stray call cannot rebind the cart.
    if (body?.replace !== true && (await client.verifyConsent()) === "ok") {
      return c.json(
        {
          error: "already_signed_in",
          message: "The Kroger sign-in is working. Send replace:true only to switch Kroger accounts.",
        },
        409,
      );
    }
    const { url, expiresAt } = await signIn.start();
    return c.json({ ok: true, url, expiresAt, redirectUri: cfg.redirectUri });
  });

  app.post("/auth/complete", async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    await signIn.complete(body?.redirect ?? body?.url ?? body?.code);
    return c.json({ ok: true, shopper: await client.consentStatus() });
  });

  app.notFound((c) => c.json({ error: "not_found", message: "Unknown route" }, 404));

  app.onError((err, c) => {
    if (err instanceof PolicyError || err instanceof SignInError) {
      return c.json({ error: err.code, message: err.message }, 400);
    }
    if (err instanceof ConsentRequiredError) {
      return c.json({ error: "consent_required", message: err.message }, 503);
    }
    if (err instanceof KrogerError) {
      // Kroger's own validation errors and rate limits pass through; the rest is an upstream failure.
      const status: 400 | 429 | 502 = err.status === 400 ? 400 : err.status === 429 ? 429 : 502;
      return c.json({ error: "kroger_error", code: err.code, message: err.message }, status);
    }
    console.error(`kroger-api: unexpected error: ${err.message}`);
    return c.json({ error: "internal", message: "Unexpected error" }, 500);
  });

  return app;
}

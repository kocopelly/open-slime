import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Config } from "./config.js";

export type StockLevel = "HIGH" | "LOW" | "TEMPORARILY_OUT_OF_STOCK";

export type Product = {
  upc: string;
  description: string;
  brand: string | null;
  size: string | null;
  soldBy: string | null;
  /** Promo price when one is active, otherwise the regular price. */
  price: number | null;
  regularPrice: number | null;
  promoPrice: number | null;
  stockLevel: StockLevel | null;
  /** Kroger lists the item for curbside pickup at the pinned store. */
  pickup: boolean;
  aisle: string | null;
};

export type StoreInfo = { locationId: string; name: string; address: string };

export type CartItem = { upc: string; quantity: number };

export type StoredToken = { refreshToken: string; issuedAt: string };

export interface TokenStore {
  read(): Promise<StoredToken | null>;
  write(token: StoredToken): Promise<void>;
}

/** A Kroger API call failed. `code` and `message` come from Kroger's error body. */
export class KrogerError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "KrogerError";
  }
}

/** No usable shopper authorization exists; the consent command must be run. */
export class ConsentRequiredError extends Error {
  constructor() {
    super("Kroger shopper sign-in is required. Run the kroger-api consent command.");
    this.name = "ConsentRequiredError";
  }
}

export class FileTokenStore implements TokenStore {
  constructor(private readonly path: string) {}

  async read(): Promise<StoredToken | null> {
    let raw: string;
    try {
      raw = await readFile(this.path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
    const parsed = JSON.parse(raw) as Partial<StoredToken>;
    if (typeof parsed.refreshToken !== "string" || !parsed.refreshToken) return null;
    return { refreshToken: parsed.refreshToken, issuedAt: String(parsed.issuedAt ?? "") };
  }

  async write(token: StoredToken): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    // Write-then-rename so a crash never leaves a truncated token file.
    const tmp = `${this.path}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(token), { mode: 0o600 });
    await rename(tmp, this.path);
  }
}

type CachedToken = { value: string; expiresAt: number };
type TokenResponse = { access_token?: string; refresh_token?: string; expires_in?: number };
type FetchLike = typeof fetch;

const EXPIRY_MARGIN_MS = 60_000;

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function asPrice(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/** Reduce Kroger's product object to the fields the agent needs. */
export function mapProduct(raw: unknown): Product | null {
  const product = asRecord(raw);
  const upc = asString(product.upc) ?? asString(product.productId);
  if (!upc) return null;
  const items = Array.isArray(product.items) ? product.items : [];
  const item = asRecord(items[0]);
  const price = asRecord(item.price);
  const fulfillment = asRecord(item.fulfillment);
  const aisles = Array.isArray(product.aisleLocations) ? product.aisleLocations : [];
  const regularPrice = asPrice(price.regular);
  const promoPrice = asPrice(price.promo);
  const stock = asString(asRecord(item.inventory).stockLevel);
  return {
    upc,
    description: asString(product.description) ?? upc,
    brand: asString(product.brand),
    size: asString(item.size),
    soldBy: asString(item.soldBy),
    price: promoPrice ?? regularPrice,
    regularPrice,
    promoPrice,
    stockLevel:
      stock === "HIGH" || stock === "LOW" || stock === "TEMPORARILY_OUT_OF_STOCK" ? stock : null,
    pickup: fulfillment.curbside === true,
    aisle: asString(asRecord(aisles[0]).description),
  };
}

export class KrogerClient {
  private appToken: CachedToken | null = null;
  private appTokenInFlight: Promise<string> | null = null;
  private customerToken: CachedToken | null = null;
  private refreshInFlight: Promise<string> | null = null;
  /** A rotated refresh token that could not be written to disk yet. */
  private unpersisted: StoredToken | null = null;
  /** The refresh token Kroger last rejected, so it is not sent again. */
  private rejectedRefreshToken: string | null = null;
  /** The refresh token that belongs with the cached shopper access token. */
  private currentRefreshToken: string | null = null;

  constructor(
    private readonly cfg: Pick<
      Config,
      "clientId" | "clientSecret" | "locationId" | "redirectUri" | "apiBase"
    >,
    private readonly store: TokenStore,
    private readonly fetchImpl: FetchLike = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  // --- tokens -------------------------------------------------------------

  private async tokenRequest(params: Record<string, string>): Promise<TokenResponse> {
    const basic = Buffer.from(`${this.cfg.clientId}:${this.cfg.clientSecret}`).toString("base64");
    const res = await this.fetchImpl(`${this.cfg.apiBase}/v1/connect/oauth2/token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${basic}`,
      },
      body: new URLSearchParams(params).toString(),
    });
    const body = asRecord(await res.json().catch(() => ({})));
    if (!res.ok) {
      throw new KrogerError(
        res.status,
        asString(body.error) ?? "token_error",
        asString(body.error_description) ?? "Kroger token request failed",
      );
    }
    return body as TokenResponse;
  }

  private cache(token: TokenResponse): CachedToken {
    if (!token.access_token) throw new KrogerError(502, "token_error", "No access token returned");
    return {
      value: token.access_token,
      expiresAt: this.now() + (token.expires_in ?? 1800) * 1000,
    };
  }

  private fresh(token: CachedToken | null): token is CachedToken {
    return token !== null && token.expiresAt - EXPIRY_MARGIN_MS > this.now();
  }

  /** App-level token: product and location reads, no shopper involved. */
  private async getAppToken(): Promise<string> {
    if (this.fresh(this.appToken)) return this.appToken.value;
    this.appTokenInFlight ??= (async () => {
      try {
        this.appToken = this.cache(
          await this.tokenRequest({ grant_type: "client_credentials", scope: "product.compact" }),
        );
        return this.appToken.value;
      } finally {
        this.appTokenInFlight = null;
      }
    })();
    return this.appTokenInFlight;
  }

  private async persist(token: StoredToken): Promise<void> {
    try {
      await this.store.write(token);
      this.unpersisted = null;
    } catch (err) {
      // Keep the token in memory; Kroger has already invalidated the previous one.
      this.unpersisted = token;
      console.error(`kroger-api: could not persist refresh token: ${(err as Error).message}`);
    }
  }

  /** Shopper token: cart writes. Refresh tokens rotate on every use. */
  private async getCustomerToken(): Promise<string> {
    // A new sign-in (possibly a different Kroger account) replaces the stored token;
    // the cached access token is only valid while the stored token is the one it came from.
    const known = this.unpersisted ?? (await this.store.read());
    if (this.fresh(this.customerToken) && known?.refreshToken === this.currentRefreshToken) {
      return this.customerToken.value;
    }
    // Single flight: two concurrent refreshes would spend the same one-time refresh token.
    this.refreshInFlight ??= (async () => {
      try {
        const stored = this.unpersisted ?? (await this.store.read());
        if (!stored || stored.refreshToken === this.rejectedRefreshToken) {
          throw new ConsentRequiredError();
        }
        let response: TokenResponse;
        try {
          response = await this.tokenRequest({
            grant_type: "refresh_token",
            refresh_token: stored.refreshToken,
          });
        } catch (err) {
          if (err instanceof KrogerError && (err.status === 400 || err.status === 401)) {
            this.rejectedRefreshToken = stored.refreshToken;
            this.unpersisted = null;
            throw new ConsentRequiredError();
          }
          throw err;
        }
        if (response.refresh_token && response.refresh_token !== stored.refreshToken) {
          await this.persist({
            refreshToken: response.refresh_token,
            issuedAt: new Date(this.now()).toISOString(),
          });
        }
        this.currentRefreshToken = response.refresh_token ?? stored.refreshToken;
        this.customerToken = this.cache(response);
        return this.customerToken.value;
      } finally {
        this.refreshInFlight = null;
      }
    })();
    return this.refreshInFlight;
  }

  /** `missing`: never authorized. `consent_required`: Kroger rejected the stored token. */
  async consentStatus(): Promise<"ok" | "missing" | "consent_required"> {
    const stored = this.unpersisted ?? (await this.store.read());
    if (!stored) return "missing";
    return stored.refreshToken === this.rejectedRefreshToken ? "consent_required" : "ok";
  }

  /**
   * Refresh the shopper token even when nothing needs it. A refresh token expires
   * after 6 months without use, which would force a new sign-in.
   */
  async keepAlive(): Promise<void> {
    if ((await this.consentStatus()) !== "ok") return;
    this.customerToken = null;
    await this.getCustomerToken();
  }

  /** Like consentStatus, but first proves the stored token still works by refreshing it. */
  async verifyConsent(): Promise<"ok" | "missing" | "consent_required"> {
    try {
      await this.keepAlive();
    } catch (err) {
      if (!(err instanceof ConsentRequiredError)) throw err;
    }
    return this.consentStatus();
  }

  /** Completes a sign-in: turns an authorization code into a stored shopper token. */
  async exchangeCode(code: string, codeVerifier: string): Promise<void> {
    const response = await this.tokenRequest({
      grant_type: "authorization_code",
      code,
      redirect_uri: this.cfg.redirectUri,
      code_verifier: codeVerifier,
    });
    if (!response.refresh_token) {
      throw new KrogerError(502, "token_error", "Kroger returned no refresh token");
    }
    await this.store.write({
      refreshToken: response.refresh_token,
      issuedAt: new Date(this.now()).toISOString(),
    });
    // Drop everything tied to the previous sign-in.
    this.unpersisted = null;
    this.rejectedRefreshToken = null;
    this.currentRefreshToken = response.refresh_token;
    this.customerToken = this.cache(response);
  }

  // --- API calls ----------------------------------------------------------

  private async apiError(res: Response): Promise<KrogerError> {
    const body = asRecord(await res.json().catch(() => ({})));
    const detail = asRecord(body.errors ?? body);
    return new KrogerError(
      res.status,
      asString(detail.code) ?? asString(body.error) ?? `http_${res.status}`,
      asString(detail.reason) ?? asString(body.error_description) ?? "Kroger request failed",
    );
  }

  /** Runs a request, retrying once with a new token when Kroger answers 401. */
  private async withToken(
    kind: "app" | "customer",
    send: (token: string) => Promise<Response>,
  ): Promise<Response> {
    const getToken = () => (kind === "app" ? this.getAppToken() : this.getCustomerToken());
    let res = await send(await getToken());
    if (res.status === 401) {
      if (kind === "app") this.appToken = null;
      else this.customerToken = null;
      res = await send(await getToken());
    }
    return res;
  }

  private get(path: string, query?: Record<string, string>): Promise<Response> {
    const url = new URL(`${this.cfg.apiBase}${path}`);
    for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, value);
    return this.withToken("app", (token) =>
      this.fetchImpl(url, {
        headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
      }),
    );
  }

  /** Search the pinned store, limited to items listed for curbside pickup. */
  async searchProducts(term: string, limit: number, start = 0): Promise<Product[]> {
    const query: Record<string, string> = {
      "filter.term": term,
      "filter.locationId": this.cfg.locationId,
      "filter.fulfillment": "csp",
      "filter.limit": String(limit),
    };
    if (start > 0) query["filter.start"] = String(start);
    const res = await this.get("/v1/products", query);
    if (!res.ok) throw await this.apiError(res);
    const data = asRecord(await res.json()).data;
    return (Array.isArray(data) ? data : [])
      .map(mapProduct)
      .filter((product): product is Product => product !== null);
  }

  async getProduct(upc: string): Promise<Product | null> {
    const res = await this.get(`/v1/products/${encodeURIComponent(upc)}`, {
      "filter.locationId": this.cfg.locationId,
    });
    if (res.status === 404) return null;
    if (!res.ok) throw await this.apiError(res);
    return mapProduct(asRecord(await res.json()).data);
  }

  async getStore(): Promise<StoreInfo | null> {
    const res = await this.get(`/v1/locations/${this.cfg.locationId}`);
    if (!res.ok) return null;
    const data = asRecord(asRecord(await res.json()).data);
    const address = asRecord(data.address);
    const parts = [address.addressLine1, address.city, address.state, address.zipCode]
      .map(asString)
      .filter(Boolean);
    return {
      locationId: this.cfg.locationId,
      name: asString(data.name) ?? this.cfg.locationId,
      address: parts.join(", "),
    };
  }

  /** Add (or, with a negative quantity, reduce) lines in the shopper's cart. Always PICKUP. */
  async addToCart(items: CartItem[]): Promise<void> {
    const body = JSON.stringify({
      items: items.map(({ upc, quantity }) => ({ upc, quantity, modality: "PICKUP" })),
    });
    const res = await this.withToken("customer", (token) =>
      this.fetchImpl(`${this.cfg.apiBase}/v1/cart/add`, {
        method: "PUT",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body,
      }),
    );
    if (!res.ok) throw await this.apiError(res);
  }
}

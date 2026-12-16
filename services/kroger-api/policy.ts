import type { Caps } from "./config.js";
import type { CartItem, Product } from "./kroger.js";

/** A request broke a cap or was malformed. Enforced here, not in the agent's prompt. */
export class PolicyError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "PolicyError";
  }
}

export type MirrorLine = {
  upc: string;
  quantity: number;
  description: string | null;
  size: string | null;
  /** Unit price seen when the item was last looked up; the real cart may differ. */
  price: number | null;
};

export type CartSnapshot = {
  lines: MirrorLine[];
  /** Null when any line has no known price. */
  estimatedTotal: number | null;
  unitsLast24h: number;
  unitsRemainingToday: number;
};

const DAY_MS = 24 * 60 * 60 * 1000;
const UPC_PATTERN = /^\d{13}$/;

/**
 * Tracks what this service added to the Kroger cart and enforces the caps.
 *
 * Kroger's public API cannot read or clear a cart, so the mirror only reflects
 * calls made here. It lives in memory and expires, because Kroger's acceptable
 * use policy forbids keeping cart data.
 */
export class CartLedger {
  private lines = new Map<string, MirrorLine>();
  private events: { at: number; units: number }[] = [];
  private lastActivity = 0;

  constructor(
    private readonly caps: Caps,
    private readonly now: () => number = Date.now,
  ) {}

  private expire(): void {
    const now = this.now();
    if (this.lines.size > 0 && now - this.lastActivity > this.caps.mirrorTtlMs) this.lines.clear();
    this.events = this.events.filter((event) => now - event.at < DAY_MS);
  }

  private unitsLast24h(): number {
    return Math.max(
      0,
      this.events.reduce((sum, event) => sum + event.units, 0),
    );
  }

  /** Check a request body against every cap. Throws PolicyError; changes nothing. */
  validate(body: unknown): CartItem[] {
    this.expire();
    const rawItems = (body as { items?: unknown } | null)?.items;
    if (!Array.isArray(rawItems) || rawItems.length === 0) {
      throw new PolicyError("invalid_request", "items must be a non-empty array");
    }
    if (rawItems.length > this.caps.maxLinesPerRequest) {
      throw new PolicyError(
        "too_many_lines",
        `At most ${this.caps.maxLinesPerRequest} lines per request`,
      );
    }

    const items: CartItem[] = [];
    const seen = new Set<string>();
    for (const raw of rawItems) {
      const { upc, quantity } = (raw ?? {}) as { upc?: unknown; quantity?: unknown };
      if (typeof upc !== "string" || !UPC_PATTERN.test(upc)) {
        throw new PolicyError("invalid_upc", "upc must be a 13-digit string");
      }
      if (seen.has(upc)) throw new PolicyError("duplicate_upc", `upc ${upc} appears twice`);
      seen.add(upc);
      if (typeof quantity !== "number" || !Number.isInteger(quantity) || quantity === 0) {
        throw new PolicyError("invalid_quantity", `quantity for ${upc} must be a non-zero integer`);
      }

      // The cap applies to the running line total, so repeated calls cannot exceed it.
      const next = (this.lines.get(upc)?.quantity ?? 0) + quantity;
      if (next > this.caps.maxQtyPerLine) {
        throw new PolicyError(
          "quantity_cap",
          `Line ${upc} would reach ${next}; the cap is ${this.caps.maxQtyPerLine}`,
        );
      }
      // Reductions are limited to what this service added, so it cannot empty a cart it did not fill.
      if (next < 0) {
        throw new PolicyError(
          "cannot_reduce",
          `Can only reduce ${upc} by what this service added (${this.lines.get(upc)?.quantity ?? 0})`,
        );
      }
      items.push({ upc, quantity });
    }

    const net = items.reduce((sum, item) => sum + item.quantity, 0);
    if (this.unitsLast24h() + net > this.caps.maxUnitsPerDay) {
      throw new PolicyError(
        "daily_cap",
        `Daily cap of ${this.caps.maxUnitsPerDay} units reached (${this.unitsLast24h()} used)`,
      );
    }
    return items;
  }

  /** Record lines Kroger accepted. */
  record(items: CartItem[], products: ReadonlyMap<string, Product>): void {
    const now = this.now();
    for (const { upc, quantity } of items) {
      const product = products.get(upc);
      const previous = this.lines.get(upc);
      const next = (previous?.quantity ?? 0) + quantity;
      if (next <= 0) {
        this.lines.delete(upc);
        continue;
      }
      this.lines.set(upc, {
        upc,
        quantity: next,
        description: product?.description ?? previous?.description ?? null,
        size: product?.size ?? previous?.size ?? null,
        price: product?.price ?? previous?.price ?? null,
      });
    }
    this.events.push({ at: now, units: items.reduce((sum, item) => sum + item.quantity, 0) });
    this.lastActivity = now;
  }

  snapshot(): CartSnapshot {
    this.expire();
    const lines = [...this.lines.values()];
    const priced = lines.every((line) => line.price !== null);
    const total = lines.reduce((sum, line) => sum + (line.price ?? 0) * line.quantity, 0);
    const used = this.unitsLast24h();
    return {
      lines,
      estimatedTotal: priced && lines.length > 0 ? Math.round(total * 100) / 100 : null,
      unitsLast24h: used,
      unitsRemainingToday: Math.max(0, this.caps.maxUnitsPerDay - used),
    };
  }

  /** Forget the mirror after checkout. The daily count is kept so a reset cannot bypass the cap. */
  reset(): void {
    this.lines.clear();
  }
}

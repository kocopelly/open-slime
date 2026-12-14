import { describe, expect, it } from "vitest";
import type { Caps } from "./config.js";
import type { Product } from "./kroger.js";
import { CartLedger, PolicyError } from "./policy.js";

const HOUR = 60 * 60 * 1000;
const caps: Caps = { maxQtyPerLine: 12, maxLinesPerRequest: 3, maxUnitsPerDay: 20, mirrorTtlMs: 48 * HOUR };
const MILK = "0001111040101";
const EGGS = "0001111060903";

function product(upc: string, price: number | null): Product {
  return {
    upc,
    description: `item ${upc}`,
    brand: null,
    size: "1 gal",
    soldBy: "UNIT",
    price,
    regularPrice: price,
    promoPrice: null,
    stockLevel: "HIGH",
    pickup: true,
    aisle: null,
  };
}

function setup() {
  const clock = { now: 1_000_000 };
  const ledger = new CartLedger(caps, () => clock.now);
  const add = (upc: string, quantity: number, price: number | null = 3.29) => {
    const items = ledger.validate({ items: [{ upc, quantity }] });
    ledger.record(items, new Map([[upc, product(upc, price)]]));
  };
  return { clock, ledger, add };
}

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (err) {
    if (err instanceof PolicyError) return err.code;
    throw err;
  }
  return "no_error";
}

describe("CartLedger.validate", () => {
  it.each([
    ["missing items", {}, "invalid_request"],
    ["empty items", { items: [] }, "invalid_request"],
    ["null body", null, "invalid_request"],
    ["short upc", { items: [{ upc: "123", quantity: 1 }] }, "invalid_upc"],
    ["numeric upc", { items: [{ upc: 1111040101, quantity: 1 }] }, "invalid_upc"],
    ["zero quantity", { items: [{ upc: MILK, quantity: 0 }] }, "invalid_quantity"],
    ["fractional quantity", { items: [{ upc: MILK, quantity: 1.5 }] }, "invalid_quantity"],
    ["string quantity", { items: [{ upc: MILK, quantity: "2" }] }, "invalid_quantity"],
    ["over the line cap", { items: [{ upc: MILK, quantity: 13 }] }, "quantity_cap"],
    [
      "duplicate upc",
      { items: [{ upc: MILK, quantity: 1 }, { upc: MILK, quantity: 1 }] },
      "duplicate_upc",
    ],
    [
      "too many lines",
      { items: ["1", "2", "3", "4"].map((d) => ({ upc: d.repeat(13), quantity: 1 })) },
      "too_many_lines",
    ],
  ])("rejects %s", (_name, body, code) => {
    expect(codeOf(() => setup().ledger.validate(body))).toBe(code);
  });

  it("accepts a valid request and returns only upc and quantity", () => {
    const items = setup().ledger.validate({ items: [{ upc: MILK, quantity: 2, modality: "DELIVERY" }] });
    expect(items).toEqual([{ upc: MILK, quantity: 2 }]);
  });

  it("applies the line cap to the running total across calls", () => {
    const { ledger, add } = setup();
    add(MILK, 8);
    expect(codeOf(() => ledger.validate({ items: [{ upc: MILK, quantity: 5 }] }))).toBe("quantity_cap");
    expect(codeOf(() => ledger.validate({ items: [{ upc: MILK, quantity: 4 }] }))).toBe("no_error");
  });

  it("allows reductions only up to what the service added", () => {
    const { ledger, add } = setup();
    expect(codeOf(() => ledger.validate({ items: [{ upc: MILK, quantity: -1 }] }))).toBe("cannot_reduce");
    add(MILK, 2);
    expect(codeOf(() => ledger.validate({ items: [{ upc: MILK, quantity: -3 }] }))).toBe("cannot_reduce");
    add(MILK, -2);
    expect(ledger.snapshot().lines).toEqual([]);
  });

  it("enforces the daily cap over a rolling 24 hours and refunds reductions", () => {
    const { clock, ledger, add } = setup();
    add(MILK, 12);
    add(EGGS, 8);
    const more = { items: [{ upc: "0001111050274", quantity: 1 }] };
    expect(codeOf(() => ledger.validate(more))).toBe("daily_cap");

    add(EGGS, -3);
    expect(ledger.snapshot().unitsRemainingToday).toBe(3);
    expect(codeOf(() => ledger.validate(more))).toBe("no_error");

    clock.now += 24 * HOUR + 1;
    expect(ledger.snapshot().unitsLast24h).toBe(0);
  });

  it("keeps the daily count when the mirror is reset", () => {
    const { ledger, add } = setup();
    add(MILK, 12);
    ledger.reset();
    expect(ledger.snapshot().lines).toEqual([]);
    expect(ledger.snapshot().unitsLast24h).toBe(12);
  });
});

describe("CartLedger.snapshot", () => {
  it("totals priced lines and reports null when a price is unknown", () => {
    const { ledger, add } = setup();
    add(MILK, 2, 3.29);
    add(EGGS, 1, 2.5);
    expect(ledger.snapshot().estimatedTotal).toBe(9.08);
    add("0001111050274", 1, null);
    expect(ledger.snapshot().estimatedTotal).toBeNull();
  });

  it("drops the mirror after the inactivity window", () => {
    const { clock, ledger, add } = setup();
    add(MILK, 2);
    clock.now += 48 * HOUR + 1;
    expect(ledger.snapshot().lines).toEqual([]);
    // After expiry the line cap starts from zero again.
    expect(codeOf(() => ledger.validate({ items: [{ upc: MILK, quantity: 12 }] }))).toBe("no_error");
  });
});

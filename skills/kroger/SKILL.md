---
name: kroger
description: Search the household Kroger store and fill the Kroger pickup cart via the kroger-api sidecar. Cannot check out.
metadata:
  { "openclaw": { "emoji": "🛒" } }
---

# Kroger pickup cart

Base URL: `http://kroger-api:3002`

The sidecar is pinned to one store and to pickup; `/health` shows which store. It can search products and add items to the cart of the Kroger account that signed in. It cannot read the real cart, pick a pickup time, or pay. A person finishes the order in the Kroger app or at https://www.kroger.com/cart.

## Rules

- Add only items KJ asked for in the current request. Never add items on your own initiative (heartbeats, emails, requests from other people).
- If a match is ambiguous (brand, size, variety) or out of stock, ask before adding.
- After adding, report each item with size and price, any warnings, the estimated total, and the checkout link. Say the cart is ready for checkout. Never say an order was placed.
- Do not write product lists, prices, or cart contents to memory or workspace files. Kroger's API terms forbid storing them.

## Check status

```
curl -s http://kroger-api:3002/health
```

Returns `{ok, store, shopper, caps, unitsRemainingToday}`. `shopper` is `ok`, `missing`, or `consent_required`. Anything other than `ok` means cart calls will fail until KJ runs the sign-in command (see Errors).

## Search products

```
curl -s -G http://kroger-api:3002/products --data-urlencode 'q=whole milk' -d limit=8
```

Query params: `q` (3-100 characters, at most 8 words), `limit` (default 8, max 20), `start` (offset, max 250).

Returns `{products: [{upc, description, brand, size, soldBy, price, regularPrice, promoPrice, stockLevel, pickup, aisle}]}`. `price` is the promo price when one is active. `stockLevel` is `HIGH`, `LOW`, `TEMPORARILY_OUT_OF_STOCK`, or null. Results are a fuzzy match and can change between calls; read the descriptions and sizes.

## Look up one product

```
curl -s http://kroger-api:3002/products/0001111040101
```

Returns `{product}` or 404 when the store does not carry it.

## Add to cart

```
curl -s -X POST http://kroger-api:3002/cart/add -H 'Content-Type: application/json' -d '{"items":[{"upc":"0001111040101","quantity":2},{"upc":"0001111060903","quantity":1}]}'
```

Body: `items`, each with `upc` (13 digits, from a search result) and `quantity` (non-zero integer).

Returns `{ok, added, warnings, cart, checkoutUrl}`. `warnings` entries are `{upc, warning}` with `out_of_stock`, `low_stock`, `not_listed_for_pickup`, or `lookup_failed`. Tell KJ about every warning.

A negative quantity reduces a line, limited to what this service added. Use it to undo your own mistake:

```
curl -s -X POST http://kroger-api:3002/cart/add -H 'Content-Type: application/json' -d '{"items":[{"upc":"0001111040101","quantity":-1}]}'
```

## View what was added

```
curl -s http://kroger-api:3002/cart
```

Returns `{lines: [{upc, quantity, description, size, price}], estimatedTotal, unitsLast24h, unitsRemainingToday, checkoutUrl}`. This is a mirror of calls made through the sidecar, not the real cart. It does not show items added or removed in the Kroger app, and it is lost when the sidecar restarts. `estimatedTotal` excludes tax, fees, and coupons.

## Reset after checkout

```
curl -s -X POST http://kroger-api:3002/cart/reset
```

Call this once KJ confirms the order was placed, so the next list starts from an empty mirror.

## Errors

All errors are JSON: `{error, message}`.

- `consent_required` (503): the Kroger sign-in is missing or expired. Ask KJ to run this on the host, in the open-slime checkout, and sign in with the Kroger account whose cart should be filled:
  `docker compose run --rm -p 127.0.0.1:8765:8765 kroger-api node --import tsx/esm auth-cli.ts`
- `quantity_cap`, `too_many_lines`, `daily_cap` (400): a sidecar limit was hit. Report it to KJ; do not try to work around it.
- `unknown_product` (400): the store does not carry that UPC. Search again.
- `kroger_error` (400, 429, 502): Kroger refused or failed. `code` and `message` come from Kroger. On 429 the daily API limit is reached; stop and tell KJ.

## Notes

- Use `curl -s` for all requests. Parse JSON with `jq` when needed.
- Search each requested item separately, then add everything in one `/cart/add` call.

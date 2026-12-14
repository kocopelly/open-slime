import { serve } from "@hono/node-server";
import { dirname, join } from "node:path";
import { createApp } from "./app.js";
import { FilePendingStore, SignInFlow } from "./auth.js";
import { loadConfig } from "./config.js";
import { FileTokenStore, KrogerClient, type StoreInfo } from "./kroger.js";
import { CartLedger } from "./policy.js";

const KEEPALIVE_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;

const cfg = loadConfig();
const client = new KrogerClient(cfg, new FileTokenStore(cfg.tokenFile));
const ledger = new CartLedger(cfg.caps);
const signIn = new SignInFlow(
  cfg,
  (code, codeVerifier) => client.exchangeCode(code, codeVerifier),
  new FilePendingStore(join(dirname(cfg.tokenFile), "pending-sign-in.json")),
  cfg.signInTtlMs,
);

let store: StoreInfo | null = null;
client
  .getStore()
  .then((info) => {
    store = info;
    console.log(`kroger-api: pinned to ${info ? `${info.name} (${info.address})` : cfg.locationId}`);
  })
  .catch((err: Error) => console.error(`kroger-api: store lookup failed: ${err.message}`));

// Refresh at startup and weekly so the shopper's refresh token never lapses from disuse.
const keepAlive = () =>
  client
    .keepAlive()
    .then(async () => console.log(`kroger-api: shopper authorization: ${await client.consentStatus()}`))
    .catch((err: Error) => console.error(`kroger-api: token keepalive failed: ${err.message}`));
void keepAlive();
setInterval(keepAlive, KEEPALIVE_INTERVAL_MS).unref();

const app = createApp({ cfg, client, signIn, ledger, getStore: () => store });
console.log(`kroger-api listening on :${cfg.port}`);
serve({ fetch: app.fetch, port: cfg.port });

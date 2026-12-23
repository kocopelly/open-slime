import { serve } from "@hono/node-server";
import { dirname, join } from "node:path";
import { createApp, createUnconfiguredApp } from "./app.js";
import { FilePendingStore, SignInFlow } from "./auth.js";
import { loadConfig } from "./config.js";
import { DriveClient, FileTokenStore } from "./drive.js";

const KEEPALIVE_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;

const loaded = loadConfig();

if (!loaded.configured) {
  console.log(`drive-api: not configured; missing ${loaded.missing.join(", ")}`);
  serve({ fetch: createUnconfiguredApp(loaded.missing).fetch, port: loaded.port });
} else {
  const cfg = loaded.cfg;
  const client = new DriveClient(cfg, new FileTokenStore(cfg.tokenFile));
  const signIn = new SignInFlow(
    cfg,
    (code, codeVerifier) => client.exchangeCode(code, codeVerifier),
    new FilePendingStore(join(dirname(cfg.tokenFile), "pending-sign-in.json")),
    cfg.signInTtlMs,
  );

  // Google expires a login that goes unused for six months. Use it at startup and weekly.
  const keepAlive = () =>
    client
      .keepAlive()
      .then((status) => console.log(`drive-api: Google login: ${status}`))
      .catch((err: Error) => console.error(`drive-api: login check failed: ${err.message}`));
  void keepAlive();
  setInterval(keepAlive, KEEPALIVE_INTERVAL_MS).unref();

  console.log(`drive-api listening on :${cfg.port}`);
  serve({ fetch: createApp({ cfg, client, signIn }).fetch, port: cfg.port });
}

// Sign-in from the host, as a fallback to the agent-relayed flow (POST /auth/start):
//   docker compose run --rm -p 127.0.0.1:8765:8765 kroger-api node --import tsx/esm auth-cli.ts
// Only useful when KROGER_REDIRECT_URI points at a port published on this machine.
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { buildAuthorizeUrl, newPendingSignIn, parseRedirect } from "./auth.js";
import { loadConfig } from "./config.js";
import { FileTokenStore, KrogerClient } from "./kroger.js";

const cfg = loadConfig();
const client = new KrogerClient(cfg, new FileTokenStore(cfg.tokenFile));
const redirect = new URL(cfg.redirectUri);
const timeoutMinutes = Number(process.env.KROGER_AUTH_TIMEOUT_MIN ?? 15);
const pending = newPendingSignIn(Date.now());

let finished = false;

/** Validate a redirect, exchange the code, and store the refresh token. */
async function complete(redirected: string): Promise<string> {
  const { code, state, error } = parseRedirect(redirected);
  if (error) throw new Error(`Kroger did not grant access (${error}).`);
  if (state !== pending.state) throw new Error("State mismatch; start the command again.");
  if (!code) throw new Error("No authorization code in the redirect.");
  await client.exchangeCode(code, pending.codeVerifier);
  finished = true;
  return "Kroger authorization saved. The cart for this Kroger account can now be filled.";
}

function finish(message: string, exitCode: number): void {
  console.log(message);
  server.close();
  // Give the browser response time to flush before the process ends.
  setTimeout(() => process.exit(exitCode), 250);
}

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", cfg.redirectUri);
  if (url.pathname !== redirect.pathname || finished) {
    res.writeHead(404).end();
    return;
  }
  complete(url.toString()).then(
    (message) => {
      res.writeHead(200, { "Content-Type": "text/plain" }).end(`${message} You can close this tab.`);
      finish(message, 0);
    },
    (err: Error) => {
      res.writeHead(400, { "Content-Type": "text/plain" }).end(`Sign-in failed: ${err.message}`);
      console.error(`Sign-in failed: ${err.message}`);
    },
  );
});

server.listen(Number(redirect.port || 80), "0.0.0.0", () => {
  console.log("Open this URL in a browser and sign in with the Kroger account whose cart should be filled:\n");
  console.log(buildAuthorizeUrl(cfg, pending));
  console.log(
    `\nWaiting ${timeoutMinutes} minutes for the redirect to ${cfg.redirectUri}.` +
      "\nIf the sign-in happened on another device, paste the full redirected URL here and press Enter.",
  );
});

// For a sign-in on a device that cannot reach this machine's loopback port.
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim() || finished) return;
  complete(line).then(
    (message) => finish(message, 0),
    (err: Error) => console.error(`Sign-in failed: ${err.message}`),
  );
});

setTimeout(() => {
  if (!finished) finish("Timed out waiting for the Kroger sign-in.", 1);
}, timeoutMinutes * 60_000).unref();

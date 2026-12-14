// One-off shopper consent. Run with a published loopback port:
//   docker compose run --rm -p 127.0.0.1:8765:8765 kroger-api node --import tsx/esm auth-cli.ts
// The long-running service has no sign-in routes, so the agent cannot start or finish this flow.
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { loadConfig } from "./config.js";
import { FileTokenStore, KrogerClient } from "./kroger.js";

const cfg = loadConfig();
const client = new KrogerClient(cfg, new FileTokenStore(cfg.tokenFile));
const redirect = new URL(cfg.redirectUri);
const timeoutMinutes = Number(process.env.KROGER_AUTH_TIMEOUT_MIN ?? 15);

const state = randomBytes(16).toString("base64url");
const codeVerifier = randomBytes(32).toString("base64url");
const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");

const authorizeUrl = new URL(`${cfg.apiBase}/v1/connect/oauth2/authorize`);
authorizeUrl.search = new URLSearchParams({
  scope: "cart.basic:write",
  response_type: "code",
  client_id: cfg.clientId,
  redirect_uri: cfg.redirectUri,
  state,
  code_challenge: codeChallenge,
  code_challenge_method: "S256",
}).toString();

let finished = false;

/** Validate a redirect's query, exchange the code, and store the refresh token. */
async function complete(params: URLSearchParams): Promise<string> {
  if (params.get("error")) {
    throw new Error(`Kroger refused: ${params.get("error")} ${params.get("error_description") ?? ""}`);
  }
  if (params.get("state") !== state) throw new Error("State mismatch; start the command again.");
  const code = params.get("code");
  if (!code) throw new Error("No authorization code in the redirect.");
  await client.exchangeCode(code, codeVerifier);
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
  complete(url.searchParams).then(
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
  console.log(authorizeUrl.toString());
  console.log(
    `\nWaiting ${timeoutMinutes} minutes for the redirect to ${cfg.redirectUri}.` +
      "\nIf the sign-in happened on another device, paste the full redirected URL here and press Enter.",
  );
});

// Fallback for a sign-in on a device that cannot reach this machine's loopback port.
createInterface({ input: process.stdin }).on("line", (line) => {
  const text = line.trim();
  if (!text || finished) return;
  let params: URLSearchParams;
  try {
    params = new URL(text).searchParams;
  } catch {
    console.error("That is not a URL.");
    return;
  }
  complete(params).then(
    (message) => finish(message, 0),
    (err: Error) => console.error(`Sign-in failed: ${err.message}`),
  );
});

setTimeout(() => {
  if (!finished) finish("Timed out waiting for the Kroger sign-in.", 1);
}, timeoutMinutes * 60_000).unref();

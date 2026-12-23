import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Config } from "./config.js";
import { DRIVE_SCOPE, DriveError, WrongAccountError } from "./drive.js";

/** A sign-in link that has been issued and not yet completed. */
export type PendingSignIn = { state: string; codeVerifier: string; createdAt: number };

export interface PendingStore {
  read(): Promise<PendingSignIn | null>;
  write(pending: PendingSignIn): Promise<void>;
  clear(): Promise<void>;
}

/** The sign-in could not be completed; `code` tells the agent what to ask for. */
export class SignInError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "SignInError";
  }
}

/** Kept on disk so a restart does not invalidate a link that was already sent out. */
export class FilePendingStore implements PendingStore {
  constructor(private readonly path: string) {}

  async read(): Promise<PendingSignIn | null> {
    let parsed: Partial<PendingSignIn>;
    try {
      parsed = JSON.parse(await readFile(this.path, "utf8")) as Partial<PendingSignIn>;
    } catch {
      return null;
    }
    if (
      typeof parsed.state !== "string" ||
      typeof parsed.codeVerifier !== "string" ||
      typeof parsed.createdAt !== "number"
    ) {
      return null;
    }
    return { state: parsed.state, codeVerifier: parsed.codeVerifier, createdAt: parsed.createdAt };
  }

  async write(pending: PendingSignIn): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(pending), { mode: 0o600 });
    await rename(tmp, this.path);
  }

  async clear(): Promise<void> {
    await rm(this.path, { force: true });
  }
}

export function challengeFor(codeVerifier: string): string {
  return createHash("sha256").update(codeVerifier).digest("base64url");
}

export function newPendingSignIn(now: number): PendingSignIn {
  return {
    state: randomBytes(16).toString("base64url"),
    codeVerifier: randomBytes(32).toString("base64url"),
    createdAt: now,
  };
}

export function buildAuthorizeUrl(
  cfg: Pick<Config, "clientId" | "redirectUri" | "accountEmail">,
  pending: PendingSignIn,
): string {
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.search = new URLSearchParams({
    client_id: cfg.clientId,
    redirect_uri: cfg.redirectUri,
    response_type: "code",
    scope: DRIVE_SCOPE,
    // offline + consent make Google return a refresh token, which is the long-lived login.
    access_type: "offline",
    prompt: "consent",
    login_hint: cfg.accountEmail,
    state: pending.state,
    code_challenge: challengeFor(pending.codeVerifier),
    code_challenge_method: "S256",
  }).toString();
  return url.toString();
}

/**
 * Pull the OAuth result out of whatever was sent back: the full redirected
 * address, that address inside a longer message, or the bare code.
 */
export function parseRedirect(input: string): {
  code: string | null;
  state: string | null;
  error: string | null;
} {
  const text = input.trim();
  const param = (name: string): string | null => {
    const match = new RegExp(`(?:^|[?&#\\s])${name}=([^&#\\s]+)`).exec(text);
    if (!match) return null;
    // Chat apps often leave sentence punctuation stuck to a pasted link.
    const raw = match[1].replace(/[.,;:!?)>\]"']+$/, "");
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  };
  let code = param("code");
  if (!code && /^[A-Za-z0-9._~/-]{8,}$/.test(text)) code = text;
  return { code, state: param("state"), error: param("error") };
}

/**
 * Sign-in that needs no access to this machine: the agent relays the link out
 * and the redirected address back. The PKCE verifier and the client secret
 * never leave the sidecar, so the relayed code is useless on its own.
 */
export class SignInFlow {
  constructor(
    private readonly cfg: Pick<Config, "clientId" | "redirectUri" | "accountEmail">,
    private readonly exchange: (code: string, codeVerifier: string) => Promise<void>,
    private readonly store: PendingStore,
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  private async current(): Promise<PendingSignIn | null> {
    const pending = await this.store.read();
    if (!pending) return null;
    if (this.now() - pending.createdAt > this.ttlMs) {
      await this.store.clear();
      return null;
    }
    return pending;
  }

  async isPending(): Promise<boolean> {
    return (await this.current()) !== null;
  }

  /** Returns the same link while one is pending, so a repeated call cannot invalidate a link already sent. */
  async start(): Promise<{ url: string; expiresAt: string }> {
    let pending = await this.current();
    if (!pending) {
      pending = newPendingSignIn(this.now());
      await this.store.write(pending);
    }
    return {
      url: buildAuthorizeUrl(this.cfg, pending),
      expiresAt: new Date(pending.createdAt + this.ttlMs).toISOString(),
    };
  }

  async complete(input: unknown): Promise<void> {
    const pending = await this.current();
    if (!pending) {
      throw new SignInError(
        "no_pending_sign_in",
        "No sign-in is in progress, or the link expired. Start a new sign-in.",
      );
    }
    if (typeof input !== "string" || !input.trim()) {
      throw new SignInError("invalid_request", "Provide the redirected address or the code.");
    }
    const { code, state, error } = parseRedirect(input);
    if (error) {
      throw new SignInError(
        "google_refused",
        `Google did not grant access (${error}). Open the sign-in link again and approve.`,
      );
    }
    if (!code) {
      throw new SignInError(
        "invalid_request",
        "No code found. Send the full address the browser shows after signing in.",
      );
    }
    // A bare code carries no state; PKCE still binds the code to this sign-in.
    if (state !== null && state !== pending.state) {
      throw new SignInError(
        "state_mismatch",
        "That address belongs to an older sign-in link. Use the newest link.",
      );
    }
    try {
      await this.exchange(code, pending.codeVerifier);
    } catch (err) {
      if (err instanceof WrongAccountError) {
        // The link stays valid so the person can sign in again with the right account.
        throw new SignInError("wrong_account", err.message);
      }
      if (err instanceof DriveError && (err.status === 400 || err.status === 401)) {
        throw new SignInError(
          "code_rejected",
          "Google rejected the code; it expired or was already used. Open the same sign-in link again and send the new address promptly.",
        );
      }
      throw err;
    }
    await this.store.clear();
  }
}

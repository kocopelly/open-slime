import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Config } from "./config.js";

export const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive";
export const FOLDER_MIME = "application/vnd.google-apps.folder";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const API_BASE = "https://www.googleapis.com/drive/v3";
const UPLOAD_URL = "https://www.googleapis.com/upload/drive/v3/files";
const ITEM_FIELDS = "id,name,mimeType,size,modifiedTime,parents,webViewLink";
const EXPIRY_MARGIN_MS = 60_000;
const FIND_LIMIT = 25;

export type Item = {
  id: string;
  name: string;
  isFolder: boolean;
  mimeType: string;
  size: number | null;
  modifiedTime: string | null;
  parents: string[];
  link: string | null;
};

export type StoredToken = { refreshToken: string; issuedAt: string; email: string };

export interface TokenStore {
  read(): Promise<StoredToken | null>;
  write(token: StoredToken): Promise<void>;
}

export type AccountStatus = "ok" | "missing" | "sign_in_required";

/** A Google call failed. `code` and `message` come from Google's error body. */
export class DriveError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "DriveError";
  }
}

/** No usable Google login exists; the sign-in must be run. */
export class SignInRequiredError extends Error {
  constructor() {
    super("Google sign-in is required. Start a sign-in with POST /auth/start.");
    this.name = "SignInRequiredError";
  }
}

/** Someone signed in with a Google account other than the configured one. */
export class WrongAccountError extends Error {
  constructor(actual: string, expected: string) {
    super(
      `That sign-in used ${actual}. This service only accepts ${expected}. Open the sign-in link again and choose that account.`,
    );
    this.name = "WrongAccountError";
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
    return {
      refreshToken: parsed.refreshToken,
      issuedAt: String(parsed.issuedAt ?? ""),
      email: String(parsed.email ?? ""),
    };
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
type ApiInit = { method?: string; headers?: Record<string, string>; body?: string | Uint8Array };

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Escape a value for use inside single quotes in a Drive search query. */
export function escapeQuery(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

function errorFrom(status: number, body: Record<string, unknown>): DriveError {
  const error = asRecord(body.error);
  const first = asRecord(Array.isArray(error.errors) ? error.errors[0] : null);
  return new DriveError(
    status,
    asString(first.reason) ?? asString(error.status) ?? "drive_error",
    asString(error.message) ?? "Google Drive request failed",
  );
}

/** Reduce Drive's file object to the fields the agent needs. */
export function mapItem(raw: unknown): Item | null {
  const file = asRecord(raw);
  const id = asString(file.id);
  if (!id) return null;
  const mimeType = asString(file.mimeType) ?? "application/octet-stream";
  const size = Number(file.size);
  return {
    id,
    name: asString(file.name) ?? id,
    isFolder: mimeType === FOLDER_MIME,
    mimeType,
    size: file.size !== undefined && Number.isFinite(size) ? size : null,
    modifiedTime: asString(file.modifiedTime),
    parents: Array.isArray(file.parents)
      ? file.parents.filter((p): p is string => typeof p === "string")
      : [],
    link: asString(file.webViewLink),
  };
}

function requireItem(raw: unknown): Item {
  const item = mapItem(raw);
  if (!item) throw new DriveError(502, "bad_response", "Google Drive returned no file");
  return item;
}

export class DriveClient {
  private access: CachedToken | null = null;
  /** The refresh token the cached access token came from. */
  private accessFor: string | null = null;
  private refreshInFlight: Promise<string> | null = null;
  /** The refresh token Google last rejected, so it is not sent again. */
  private rejected: string | null = null;

  constructor(
    private readonly cfg: Pick<Config, "clientId" | "clientSecret" | "redirectUri" | "accountEmail">,
    private readonly store: TokenStore,
    private readonly fetchImpl: FetchLike = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  // --- tokens -------------------------------------------------------------

  private async tokenRequest(params: Record<string, string>): Promise<TokenResponse> {
    const res = await this.fetchImpl(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: this.cfg.clientId,
        client_secret: this.cfg.clientSecret,
        ...params,
      }).toString(),
    });
    const body = asRecord(await res.json().catch(() => ({})));
    if (!res.ok) {
      throw new DriveError(
        res.status,
        asString(body.error) ?? "token_error",
        asString(body.error_description) ?? "Google token request failed",
      );
    }
    return body as TokenResponse;
  }

  private cache(token: TokenResponse): CachedToken {
    if (!token.access_token) throw new DriveError(502, "token_error", "No access token returned");
    return { value: token.access_token, expiresAt: this.now() + (token.expires_in ?? 3600) * 1000 };
  }

  private fresh(token: CachedToken | null): token is CachedToken {
    return token !== null && token.expiresAt - EXPIRY_MARGIN_MS > this.now();
  }

  private async emailFor(accessToken: string): Promise<string> {
    const res = await this.fetchImpl(`${API_BASE}/about?fields=user(emailAddress)`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const body = asRecord(await res.json().catch(() => ({})));
    if (!res.ok) throw errorFrom(res.status, body);
    const email = asString(asRecord(body.user).emailAddress);
    if (!email) throw new DriveError(502, "bad_response", "Google did not report which account signed in");
    return email.toLowerCase();
  }

  /** Complete a sign-in. Stores the login only when it belongs to the configured account. */
  async exchangeCode(code: string, codeVerifier: string): Promise<void> {
    const token = await this.tokenRequest({
      grant_type: "authorization_code",
      code,
      code_verifier: codeVerifier,
      redirect_uri: this.cfg.redirectUri,
    });
    const access = this.cache(token);
    if (!token.refresh_token) {
      throw new DriveError(
        502,
        "no_refresh_token",
        "Google returned no long-lived login. Remove this app at https://myaccount.google.com/permissions and sign in again.",
      );
    }
    const email = await this.emailFor(access.value);
    if (email !== this.cfg.accountEmail) {
      // Drop the grant at Google too, so the wrong account is not left connected.
      await this.fetchImpl(REVOKE_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: token.refresh_token }).toString(),
      }).catch(() => undefined);
      throw new WrongAccountError(email, this.cfg.accountEmail);
    }
    await this.store.write({
      refreshToken: token.refresh_token,
      issuedAt: new Date(this.now()).toISOString(),
      email,
    });
    this.access = access;
    this.accessFor = token.refresh_token;
    this.rejected = null;
  }

  private async getAccessToken(force = false): Promise<string> {
    const stored = await this.store.read();
    if (!stored) throw new SignInRequiredError();
    if (!force && this.fresh(this.access) && this.accessFor === stored.refreshToken) {
      return this.access.value;
    }
    if (stored.refreshToken === this.rejected) throw new SignInRequiredError();
    this.refreshInFlight ??= (async () => {
      try {
        const token = await this.tokenRequest({
          grant_type: "refresh_token",
          refresh_token: stored.refreshToken,
        });
        this.access = this.cache(token);
        this.accessFor = stored.refreshToken;
        return this.access.value;
      } catch (err) {
        if (err instanceof DriveError && err.code === "invalid_grant") {
          this.rejected = stored.refreshToken;
          this.access = null;
          throw new SignInRequiredError();
        }
        throw err;
      } finally {
        this.refreshInFlight = null;
      }
    })();
    return this.refreshInFlight;
  }

  /** What is known without calling Google. */
  async accountStatus(): Promise<AccountStatus> {
    const stored = await this.store.read();
    if (!stored) return "missing";
    return stored.refreshToken === this.rejected ? "sign_in_required" : "ok";
  }

  /** Ask Google whether the stored login still works. */
  async verify(): Promise<AccountStatus> {
    try {
      await this.getAccessToken(true);
      return "ok";
    } catch (err) {
      if (err instanceof SignInRequiredError) return this.accountStatus();
      throw err;
    }
  }

  /** Use the login so that Google does not expire it for inactivity. */
  async keepAlive(): Promise<AccountStatus> {
    return this.verify();
  }

  async accountEmail(): Promise<string | null> {
    return (await this.store.read())?.email || null;
  }

  // --- Drive --------------------------------------------------------------

  private async api(url: string, init: ApiInit = {}): Promise<Record<string, unknown>> {
    for (let attempt = 0; ; attempt++) {
      const token = await this.getAccessToken(attempt > 0);
      const res = await this.fetchImpl(url, {
        method: init.method ?? "GET",
        headers: { ...init.headers, Authorization: `Bearer ${token}` },
        // fetch accepts raw bytes; the DOM typings reject a Uint8Array over a generic buffer.
        body: init.body as BodyInit | undefined,
      });
      // An access token can be revoked before it expires; refresh once and retry.
      if (res.status === 401 && attempt === 0) continue;
      const body = asRecord(await res.json().catch(() => ({})));
      if (!res.ok) throw errorFrom(res.status, body);
      return body;
    }
  }

  private async query(q: string, pageSize: number, orderBy = "folder,name"): Promise<Item[]> {
    const url = new URL(`${API_BASE}/files`);
    url.search = new URLSearchParams({
      q,
      pageSize: String(pageSize),
      orderBy,
      fields: `files(${ITEM_FIELDS})`,
      supportsAllDrives: "true",
      includeItemsFromAllDrives: "true",
    }).toString();
    const body = await this.api(url.toString());
    const files = Array.isArray(body.files) ? body.files : [];
    return files.map(mapItem).filter((item): item is Item => item !== null);
  }

  /**
   * Files and folders whose name contains `name`, among everything the account can see.
   *
   * Google's search index matches only the beginning of words, and it can take
   * a while to include a newly shared item. The most recent items are therefore
   * also listed without a search and matched here.
   */
  async find(name: string): Promise<Item[]> {
    const [indexed, recent] = await Promise.all([
      this.query(`name contains '${escapeQuery(name)}' and trashed = false`, FIND_LIMIT),
      this.query("trashed = false", 200, "recency desc"),
    ]);
    const needle = name.toLowerCase();
    const found = new Map<string, Item>();
    for (const item of indexed) found.set(item.id, item);
    for (const item of recent) {
      if (item.name.toLowerCase().includes(needle)) found.set(item.id, item);
    }
    return [...found.values()].slice(0, FIND_LIMIT);
  }

  list(folderId: string): Promise<Item[]> {
    return this.query(`'${escapeQuery(folderId)}' in parents and trashed = false`, 200);
  }

  async get(id: string): Promise<Item> {
    const params = new URLSearchParams({ fields: ITEM_FIELDS, supportsAllDrives: "true" });
    return requireItem(await this.api(`${API_BASE}/files/${encodeURIComponent(id)}?${params}`));
  }

  async createFolder(name: string, parent: string): Promise<Item> {
    const params = new URLSearchParams({ fields: ITEM_FIELDS, supportsAllDrives: "true" });
    return requireItem(
      await this.api(`${API_BASE}/files?${params}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parent] }),
      }),
    );
  }

  async upload(file: {
    name: string;
    parent: string;
    contentType: string;
    bytes: Uint8Array;
  }): Promise<Item> {
    const boundary = `drive-api-${randomBytes(12).toString("hex")}`;
    const metadata = JSON.stringify({ name: file.name, parents: [file.parent] });
    const body = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n` +
          `--${boundary}\r\nContent-Type: ${file.contentType}\r\n\r\n`,
      ),
      file.bytes,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const params = new URLSearchParams({
      uploadType: "multipart",
      fields: ITEM_FIELDS,
      supportsAllDrives: "true",
    });
    return requireItem(
      await this.api(`${UPLOAD_URL}?${params}`, {
        method: "POST",
        headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
        body,
      }),
    );
  }

  /** Rename an item, move it to another folder, or both. */
  async update(id: string, change: { name?: string; parent?: string }): Promise<Item> {
    const params = new URLSearchParams({ fields: ITEM_FIELDS, supportsAllDrives: "true" });
    if (change.parent !== undefined) {
      const current = await this.get(id);
      const remove = current.parents.filter((parent) => parent !== change.parent);
      if (!current.parents.includes(change.parent)) params.set("addParents", change.parent);
      if (remove.length > 0) params.set("removeParents", remove.join(","));
    }
    return requireItem(
      await this.api(`${API_BASE}/files/${encodeURIComponent(id)}?${params}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(change.name !== undefined ? { name: change.name } : {}),
      }),
    );
  }
}

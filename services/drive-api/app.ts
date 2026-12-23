import { Hono } from "hono";
import { SignInError } from "./auth.js";
import type { Config } from "./config.js";
import { DriveError, SignInRequiredError, type AccountStatus, type Item } from "./drive.js";

/** The parts of DriveClient the HTTP layer uses. */
export interface DriveApi {
  accountStatus(): Promise<AccountStatus>;
  verify(): Promise<AccountStatus>;
  accountEmail(): Promise<string | null>;
  find(name: string): Promise<Item[]>;
  list(folderId: string): Promise<Item[]>;
  createFolder(name: string, parent: string): Promise<Item>;
  upload(file: { name: string; parent: string; contentType: string; bytes: Uint8Array }): Promise<Item>;
  update(id: string, change: { name?: string; parent?: string }): Promise<Item>;
}

/** The parts of SignInFlow the HTTP layer uses. */
export interface SignInApi {
  start(): Promise<{ url: string; expiresAt: string }>;
  complete(input: unknown): Promise<void>;
  isPending(): Promise<boolean>;
}

export type AppDeps = {
  cfg: Pick<Config, "maxUploadBytes" | "redirectUri" | "accountEmail">;
  client: DriveApi;
  signIn: SignInApi;
};

/** The request itself is wrong; the caller can fix it and retry. */
export class RequestError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: 400 | 413 = 400,
  ) {
    super(message);
    this.name = "RequestError";
  }
}

const ID_PATTERN = /^[A-Za-z0-9_-]{10,200}$/;
const CONTENT_TYPE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9.+-]*\/[A-Za-z0-9][A-Za-z0-9.+-]*$/;
const TYPES_BY_EXTENSION: Record<string, string> = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  txt: "text/plain",
  md: "text/markdown",
  csv: "text/csv",
  json: "application/json",
  html: "text/html",
  zip: "application/zip",
};

export function driveId(raw: unknown, field: string): string {
  if (typeof raw !== "string" || !ID_PATTERN.test(raw)) {
    throw new RequestError("invalid_id", `${field} must be a Google Drive id`);
  }
  return raw;
}

export function itemName(raw: unknown): string {
  const name = typeof raw === "string" ? raw.trim() : "";
  if (!name || name.length > 200) {
    throw new RequestError("invalid_name", "name must be 1 to 200 characters");
  }
  if (/[\u0000-\u001f\u007f/\\]/.test(name)) {
    throw new RequestError("invalid_name", "name must not contain slashes or control characters");
  }
  return name;
}

/**
 * The type to store the file as. curl sends a form type for raw bodies unless
 * told otherwise, so that value is treated as "not given" and the file
 * extension decides.
 */
export function contentTypeFor(header: string | undefined, name: string): string {
  const given = (header ?? "").split(";")[0].trim().toLowerCase();
  if (given && given !== "application/x-www-form-urlencoded" && CONTENT_TYPE_PATTERN.test(given)) {
    return given;
  }
  const extension = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "";
  return TYPES_BY_EXTENSION[extension] ?? "application/octet-stream";
}

export function createApp({ cfg, client, signIn }: AppDeps): Hono {
  const app = new Hono();

  app.get("/health", async (c) =>
    c.json({
      ok: true,
      account: await client.accountStatus(),
      email: await client.accountEmail(),
      expectedEmail: cfg.accountEmail,
      signInPending: await signIn.isPending(),
      maxUploadBytes: cfg.maxUploadBytes,
    }),
  );

  app.get("/find", async (c) => {
    const name = (c.req.query("name") ?? "").trim();
    if (name.length < 2 || name.length > 100) {
      throw new RequestError("invalid_request", "name must be 2 to 100 characters");
    }
    return c.json({ items: await client.find(name) });
  });

  app.get("/folders/:id", async (c) => {
    const id = driveId(c.req.param("id"), "id");
    return c.json({ items: await client.list(id) });
  });

  app.post("/folders", async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    const folder = await client.createFolder(itemName(body?.name), driveId(body?.parent, "parent"));
    return c.json({ ok: true, folder });
  });

  app.post("/files", async (c) => {
    const name = itemName(c.req.query("name"));
    const parent = driveId(c.req.query("parent"), "parent");
    const tooLarge = () =>
      new RequestError("too_large", `the file is over the ${cfg.maxUploadBytes}-byte limit`, 413);
    // Refuse early when the caller declares the size, then check what actually arrived.
    if (Number(c.req.header("content-length") ?? 0) > cfg.maxUploadBytes) throw tooLarge();
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    if (bytes.length === 0) {
      throw new RequestError("invalid_request", "the request body is empty; send the file's bytes");
    }
    if (bytes.length > cfg.maxUploadBytes) throw tooLarge();
    const file = await client.upload({
      name,
      parent,
      contentType: contentTypeFor(c.req.header("content-type"), name),
      bytes,
    });
    return c.json({ ok: true, file });
  });

  app.patch("/files/:id", async (c) => {
    const id = driveId(c.req.param("id"), "id");
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    const change: { name?: string; parent?: string } = {};
    if (body?.name !== undefined) change.name = itemName(body.name);
    if (body?.parent !== undefined) change.parent = driveId(body.parent, "parent");
    if (change.name === undefined && change.parent === undefined) {
      throw new RequestError("invalid_request", "send name, parent, or both");
    }
    return c.json({ ok: true, file: await client.update(id, change) });
  });

  // Sign-in is relayed by the agent: it sends the link out and posts the redirected
  // address back. The person never needs access to this machine.
  app.post("/auth/start", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { replace?: unknown } | null;
    // A working login is only replaced on request, so a stray call cannot drop it.
    if (body?.replace !== true && (await client.verify()) === "ok") {
      return c.json(
        {
          error: "already_signed_in",
          message: "The Google login is working. Send replace:true only to sign in again.",
        },
        409,
      );
    }
    const { url, expiresAt } = await signIn.start();
    return c.json({
      ok: true,
      url,
      expiresAt,
      signInAs: cfg.accountEmail,
      redirectUri: cfg.redirectUri,
    });
  });

  app.post("/auth/complete", async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    await signIn.complete(body?.redirect ?? body?.url ?? body?.code);
    return c.json({ ok: true, account: await client.accountStatus(), email: await client.accountEmail() });
  });

  app.notFound((c) => c.json({ error: "not_found", message: "Unknown route" }, 404));

  app.onError((err, c) => {
    if (err instanceof RequestError) {
      return c.json({ error: err.code, message: err.message }, err.status);
    }
    if (err instanceof SignInError) {
      return c.json({ error: err.code, message: err.message }, 400);
    }
    if (err instanceof SignInRequiredError) {
      return c.json({ error: "sign_in_required", message: err.message }, 503);
    }
    if (err instanceof DriveError) {
      const status: 400 | 403 | 404 | 429 | 502 =
        err.status === 400 || err.status === 403 || err.status === 404 || err.status === 429
          ? err.status
          : 502;
      const hint =
        err.status === 404
          ? ` The item does not exist, or it is not shared with ${cfg.accountEmail}.`
          : "";
      return c.json({ error: "drive_error", code: err.code, message: err.message + hint }, status);
    }
    console.error(`drive-api: unexpected error: ${err.message}`);
    return c.json({ error: "internal", message: "Unexpected error" }, 500);
  });

  return app;
}

/** Served until the credentials are in place, so the missing settings are visible. */
export function createUnconfiguredApp(missing: string[]): Hono {
  const app = new Hono();
  const message = `drive-api is not configured. Missing settings: ${missing.join(", ")}.`;
  app.get("/health", (c) => c.json({ ok: false, account: "not_configured", missing }));
  app.all("*", (c) => c.json({ error: "not_configured", message }, 503));
  return app;
}

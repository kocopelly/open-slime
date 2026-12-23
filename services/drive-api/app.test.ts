import { describe, expect, it } from "vitest";
import { contentTypeFor, createApp, createUnconfiguredApp, type DriveApi, type SignInApi } from "./app.js";
import { SignInError } from "./auth.js";
import { DriveError, SignInRequiredError, type Item } from "./drive.js";

const FOLDER = "folder-id-0001";
const FILE = "file-id-00001";

function item(overrides: Partial<Item> = {}): Item {
  return {
    id: FILE,
    name: "a.pdf",
    isFolder: false,
    mimeType: "application/pdf",
    size: 4,
    modifiedTime: null,
    parents: [FOLDER],
    link: null,
    ...overrides,
  };
}

function setup(overrides: Partial<DriveApi> = {}, signInOverrides: Partial<SignInApi> = {}) {
  const uploads: { name: string; parent: string; contentType: string; bytes: Uint8Array }[] = [];
  const updates: { id: string; change: { name?: string; parent?: string } }[] = [];
  const completed: unknown[] = [];
  const client: DriveApi = {
    accountStatus: async () => "ok",
    verify: async () => "ok",
    accountEmail: async () => "bot@example.com",
    find: async () => [item({ id: FOLDER, name: "Receipts", isFolder: true })],
    list: async () => [item()],
    createFolder: async (name, parent) => item({ id: "new-folder-001", name, isFolder: true, parents: [parent] }),
    upload: async (file) => {
      uploads.push(file);
      return item({ name: file.name, parents: [file.parent] });
    },
    update: async (id, change) => {
      updates.push({ id, change });
      return item({ id, ...(change.name ? { name: change.name } : {}) });
    },
    ...overrides,
  };
  const signIn: SignInApi = {
    start: async () => ({ url: "https://accounts.google.com/o/oauth2/v2/auth?state=abc", expiresAt: "2030-01-01T00:00:00.000Z" }),
    complete: async (input) => {
      completed.push(input);
    },
    isPending: async () => false,
    ...signInOverrides,
  };
  const app = createApp({
    cfg: { maxUploadBytes: 64, redirectUri: "http://127.0.0.1:8766", accountEmail: "bot@example.com" },
    client,
    signIn,
  });
  const json = (method: string, path: string, body: unknown) =>
    app.request(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const upload = (query: string, body: Uint8Array | string, headers: Record<string, string> = {}) =>
    app.request(`/files?${query}`, { method: "POST", headers, body: body as BodyInit });
  return { app, json, upload, uploads, updates, completed };
}

describe("GET /health", () => {
  it("reports the account and the upload limit", async () => {
    const res = await setup().app.request("/health");
    expect(await res.json()).toMatchObject({ ok: true, account: "ok", email: "bot@example.com", expectedEmail: "bot@example.com", maxUploadBytes: 64 });
  });
});

describe("POST /files", () => {
  it("uploads the body under the given name and folder", async () => {
    const { upload, uploads } = setup();
    const res = await upload(`name=${encodeURIComponent("2026-09-19 Airport meal.pdf")}&parent=${FOLDER}`, new Uint8Array([1, 2, 3, 4]), { "Content-Type": "application/pdf" });
    expect(res.status).toBe(200);
    expect(uploads[0]).toMatchObject({ name: "2026-09-19 Airport meal.pdf", parent: FOLDER, contentType: "application/pdf" });
    expect([...uploads[0].bytes]).toEqual([1, 2, 3, 4]);
  });

  it("refuses a file over the limit", async () => {
    const { upload, uploads } = setup();
    const res = await upload(`name=big.pdf&parent=${FOLDER}`, new Uint8Array(65));
    expect(res.status).toBe(413);
    expect(uploads).toHaveLength(0);
  });

  it("refuses an empty body, a bad folder id and unsafe names", async () => {
    const { upload, uploads } = setup();
    expect((await upload(`name=a.pdf&parent=${FOLDER}`, "")).status).toBe(400);
    expect((await upload("name=a.pdf&parent=../etc", new Uint8Array([1]))).status).toBe(400);
    expect((await upload(`parent=${FOLDER}`, new Uint8Array([1]))).status).toBe(400);
    for (const name of ["a/b.pdf", "a\\b.pdf", "line\nbreak.pdf", "x".repeat(201)]) {
      const res = await upload(`name=${encodeURIComponent(name)}&parent=${FOLDER}`, new Uint8Array([1]));
      expect(res.status, name).toBe(400);
    }
    expect(uploads).toHaveLength(0);
  });

  it("uses the file extension when the caller sends curl's default type", () => {
    expect(contentTypeFor("application/x-www-form-urlencoded", "receipt.PDF")).toBe("application/pdf");
    expect(contentTypeFor(undefined, "photo.jpeg")).toBe("image/jpeg");
    expect(contentTypeFor("image/png; charset=binary", "anything")).toBe("image/png");
    expect(contentTypeFor("not a type", "notes")).toBe("application/octet-stream");
  });
});

describe("folders and moves", () => {
  it("lists a folder and finds items by name", async () => {
    const { app } = setup();
    expect(((await (await app.request(`/folders/${FOLDER}`)).json()) as { items: Item[] }).items).toHaveLength(1);
    expect(((await (await app.request("/find?name=Receipts")).json()) as { items: Item[] }).items[0].isFolder).toBe(true);
    expect((await app.request("/find?name=a")).status).toBe(400);
    expect((await app.request("/folders/not-an-id!")).status).toBe(400);
  });

  it("creates a folder", async () => {
    const res = await setup().json("POST", "/folders", { name: "September Offsite 2026", parent: FOLDER });
    expect(await res.json()).toMatchObject({ ok: true, folder: { name: "September Offsite 2026", isFolder: true } });
  });

  it("renames, moves, and refuses an empty change", async () => {
    const { json, updates } = setup();
    expect((await json("PATCH", `/files/${FILE}`, { name: "b.pdf", parent: FOLDER })).status).toBe(200);
    expect(updates[0]).toEqual({ id: FILE, change: { name: "b.pdf", parent: FOLDER } });
    expect((await json("PATCH", `/files/${FILE}`, {})).status).toBe(400);
    expect((await json("PATCH", `/files/${FILE}`, { parent: "bad id" })).status).toBe(400);
  });

  it("has no route to delete or share", async () => {
    const { app } = setup();
    expect((await app.request(`/files/${FILE}`, { method: "DELETE" })).status).toBe(404);
    expect((await app.request(`/files/${FILE}/permissions`, { method: "POST" })).status).toBe(404);
  });
});

describe("sign-in", () => {
  it("does not replace a working login unless asked", async () => {
    const { json } = setup();
    expect((await json("POST", "/auth/start", {})).status).toBe(409);
    const res = await json("POST", "/auth/start", { replace: true });
    expect(await res.json()).toMatchObject({ ok: true, signInAs: "bot@example.com", redirectUri: "http://127.0.0.1:8766" });
  });

  it("starts a sign-in when no login works", async () => {
    const { json } = setup({ verify: async () => "missing" });
    expect((await json("POST", "/auth/start", {})).status).toBe(200);
  });

  it("passes the pasted address on and reports sign-in problems as 400", async () => {
    const ok = setup();
    await ok.json("POST", "/auth/complete", { redirect: "http://127.0.0.1:8766/?code=abc&state=s" });
    expect(ok.completed).toEqual(["http://127.0.0.1:8766/?code=abc&state=s"]);
    const bad = setup({}, { complete: async () => { throw new SignInError("wrong_account", "wrong account"); } });
    const res = await bad.json("POST", "/auth/complete", { redirect: "x" });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "wrong_account" });
  });
});

describe("errors", () => {
  it("answers 503 when sign-in is required", async () => {
    const { app } = setup({ list: async () => { throw new SignInRequiredError(); } });
    const res = await app.request(`/folders/${FOLDER}`);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: "sign_in_required" });
  });

  it("explains a 404 from Google as missing or not shared", async () => {
    const { app } = setup({ list: async () => { throw new DriveError(404, "notFound", "File not found: x."); } });
    const res = await app.request(`/folders/${FOLDER}`);
    expect(res.status).toBe(404);
    expect(((await res.json()) as { message: string }).message).toContain("not shared with bot@example.com");
  });

  it("reports other Google failures as 502", async () => {
    const { app } = setup({ list: async () => { throw new DriveError(500, "backendError", "boom"); } });
    expect((await app.request(`/folders/${FOLDER}`)).status).toBe(502);
  });
});

describe("unconfigured service", () => {
  it("names the missing settings and refuses everything else", async () => {
    const app = createUnconfiguredApp(["DRIVE_CLIENT_ID", "DRIVE_CLIENT_SECRET"]);
    expect(await (await app.request("/health")).json()).toEqual({ ok: false, account: "not_configured", missing: ["DRIVE_CLIENT_ID", "DRIVE_CLIENT_SECRET"] });
    const res = await app.request("/files?name=a&parent=b", { method: "POST", body: "x" });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: "not_configured" });
  });
});

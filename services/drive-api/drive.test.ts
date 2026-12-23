import { describe, expect, it } from "vitest";
import {
  DriveClient,
  DriveError,
  SignInRequiredError,
  WrongAccountError,
  escapeQuery,
  mapItem,
  type StoredToken,
  type TokenStore,
} from "./drive.js";

const cfg = {
  clientId: "client-id",
  clientSecret: "client-secret",
  redirectUri: "http://127.0.0.1:8766",
  accountEmail: "bot@example.com",
};

type Call = { url: string; method: string; headers: Record<string, string>; body: string | Buffer };
type Reply = { status?: number; json: unknown };

function memoryStore(initial: StoredToken | null = null): TokenStore & { token: StoredToken | null } {
  return {
    token: initial,
    async read() {
      return this.token;
    },
    async write(token) {
      this.token = token;
    },
  };
}

/** A fetch stand-in: each handler answers the calls whose URL contains its key. */
function fakeFetch(handlers: Record<string, (call: Call, count: number) => Reply>) {
  const calls: Call[] = [];
  const counts: Record<string, number> = {};
  const impl = (async (input: unknown, init: RequestInit = {}) => {
    const url = String(input);
    const raw = init.body;
    const call: Call = {
      url,
      method: init.method ?? "GET",
      headers: (init.headers ?? {}) as Record<string, string>,
      body: typeof raw === "string" ? raw : raw ? Buffer.from(raw as Uint8Array) : "",
    };
    calls.push(call);
    const key = Object.keys(handlers).find((candidate) => url.includes(candidate));
    if (!key) throw new Error(`unexpected request to ${url}`);
    counts[key] = (counts[key] ?? 0) + 1;
    const reply = handlers[key](call, counts[key]);
    return new Response(JSON.stringify(reply.json), { status: reply.status ?? 200 });
  }) as typeof fetch;
  return { impl, calls, counts };
}

const stored: StoredToken = { refreshToken: "refresh-1", issuedAt: "2026-01-01", email: "bot@example.com" };
const tokenOk = { json: { access_token: "access-1", expires_in: 3600 } };
const fileJson = { id: "file-id-0001", name: "a.pdf", mimeType: "application/pdf", size: "12", parents: ["folder-old-01"] };

describe("login handling", () => {
  it("refreshes once and reuses the access token until it nears expiry", async () => {
    let now = 1_000_000;
    const net = fakeFetch({ "oauth2.googleapis.com/token": () => tokenOk, "/files": () => ({ json: { files: [] } }) });
    const client = new DriveClient(cfg, memoryStore(stored), net.impl, () => now);
    await client.list("folder-id-0001");
    await client.list("folder-id-0001");
    expect(net.counts["oauth2.googleapis.com/token"]).toBe(1);
    now += 3600 * 1000;
    await client.list("folder-id-0001");
    expect(net.counts["oauth2.googleapis.com/token"]).toBe(2);
    expect(net.calls[0].body).toContain("grant_type=refresh_token");
    expect(net.calls[1].headers.Authorization).toBe("Bearer access-1");
  });

  it("reports sign-in required when Google rejects the login, and does not resend it", async () => {
    const net = fakeFetch({
      "oauth2.googleapis.com/token": () => ({ status: 400, json: { error: "invalid_grant" } }),
    });
    const client = new DriveClient(cfg, memoryStore(stored), net.impl);
    await expect(client.list("folder-id-0001")).rejects.toBeInstanceOf(SignInRequiredError);
    await expect(client.list("folder-id-0001")).rejects.toBeInstanceOf(SignInRequiredError);
    expect(net.counts["oauth2.googleapis.com/token"]).toBe(1);
    expect(await client.accountStatus()).toBe("sign_in_required");
  });

  it("reports a missing login without calling Google", async () => {
    const net = fakeFetch({});
    const client = new DriveClient(cfg, memoryStore(), net.impl);
    expect(await client.accountStatus()).toBe("missing");
    expect(await client.verify()).toBe("missing");
    await expect(client.find("receipts")).rejects.toBeInstanceOf(SignInRequiredError);
    expect(net.calls).toHaveLength(0);
  });

  it("refreshes and retries once when Google answers 401", async () => {
    const net = fakeFetch({
      "oauth2.googleapis.com/token": () => tokenOk,
      "/files": (_call, count) => (count === 1 ? { status: 401, json: {} } : { json: { files: [fileJson] } }),
    });
    const client = new DriveClient(cfg, memoryStore(stored), net.impl);
    const items = await client.list("folder-id-0001");
    expect(items.map((item) => item.name)).toEqual(["a.pdf"]);
    expect(net.counts["oauth2.googleapis.com/token"]).toBe(2);
  });
});

describe("completing a sign-in", () => {
  const exchange = { json: { access_token: "access-new", refresh_token: "refresh-new", expires_in: 3600 } };

  it("stores the login when the configured account signed in", async () => {
    const store = memoryStore();
    const net = fakeFetch({
      "oauth2.googleapis.com/token": () => exchange,
      "/about": () => ({ json: { user: { emailAddress: "Bot@Example.com" } } }),
    });
    const client = new DriveClient(cfg, store, net.impl);
    await client.exchangeCode("the-code", "the-verifier");
    expect(store.token).toMatchObject({ refreshToken: "refresh-new", email: "bot@example.com" });
    expect(net.calls[0].body).toContain("code_verifier=the-verifier");
    expect(net.calls[0].body).toContain("client_secret=client-secret");
    expect(await client.accountStatus()).toBe("ok");
  });

  it("refuses another account, stores nothing and revokes the grant", async () => {
    const store = memoryStore(stored);
    const net = fakeFetch({
      "oauth2.googleapis.com/token": () => exchange,
      "/about": () => ({ json: { user: { emailAddress: "someone.else@example.com" } } }),
      "oauth2.googleapis.com/revoke": () => ({ json: {} }),
    });
    const client = new DriveClient(cfg, store, net.impl);
    await expect(client.exchangeCode("the-code", "the-verifier")).rejects.toBeInstanceOf(WrongAccountError);
    expect(store.token).toEqual(stored);
    expect(net.counts["oauth2.googleapis.com/revoke"]).toBe(1);
    expect(String(net.calls.at(-1)?.body)).toContain("token=refresh-new");
  });

  it("fails when Google returns no long-lived login", async () => {
    const store = memoryStore();
    const net = fakeFetch({ "oauth2.googleapis.com/token": () => ({ json: { access_token: "a", expires_in: 3600 } }) });
    const client = new DriveClient(cfg, store, net.impl);
    await expect(client.exchangeCode("c", "v")).rejects.toMatchObject({ code: "no_refresh_token" });
    expect(store.token).toBeNull();
  });
});

describe("Drive operations", () => {
  function signedIn(handlers: Record<string, (call: Call, count: number) => Reply>) {
    const net = fakeFetch({ "oauth2.googleapis.com/token": () => tokenOk, ...handlers });
    return { net, client: new DriveClient(cfg, memoryStore(stored), net.impl) };
  }

  it("uploads the metadata and the exact bytes in one multipart request", async () => {
    const { net, client } = signedIn({ "/upload/drive/v3/files": () => ({ json: fileJson }) });
    const bytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0x0d, 0x0a]);
    const file = await client.upload({ name: "a.pdf", parent: "folder-id-0001", contentType: "application/pdf", bytes });
    expect(file).toMatchObject({ id: "file-id-0001", size: 12, isFolder: false });
    const call = net.calls.at(-1) as Call;
    expect(call.method).toBe("POST");
    expect(call.url).toContain("uploadType=multipart");
    const boundary = /boundary=(.+)$/.exec(call.headers["Content-Type"])?.[1] as string;
    const body = call.body as Buffer;
    expect(body.toString("latin1")).toContain('{"name":"a.pdf","parents":["folder-id-0001"]}');
    expect(body.toString("latin1")).toContain("Content-Type: application/pdf\r\n\r\n");
    expect(body.includes(bytes)).toBe(true);
    expect(body.toString("latin1").endsWith(`\r\n--${boundary}--\r\n`)).toBe(true);
  });

  it("moves an item by swapping its parent folder", async () => {
    const { net, client } = signedIn({ "/files/file-id-0001": (call) => ({ json: call.method === "GET" ? fileJson : { ...fileJson, parents: ["folder-new-01"] } }) });
    const moved = await client.update("file-id-0001", { parent: "folder-new-01" });
    expect(moved.parents).toEqual(["folder-new-01"]);
    const patch = net.calls.at(-1) as Call;
    expect(patch.method).toBe("PATCH");
    expect(patch.url).toContain("addParents=folder-new-01");
    expect(patch.url).toContain("removeParents=folder-old-01");
    expect(patch.body).toBe("{}");
  });

  it("renames without touching the parents", async () => {
    const { net, client } = signedIn({ "/files/file-id-0001": () => ({ json: { ...fileJson, name: "b.pdf" } }) });
    await client.update("file-id-0001", { name: "b.pdf" });
    const patch = net.calls.at(-1) as Call;
    expect(patch.url).not.toContain("addParents");
    expect(patch.body).toBe('{"name":"b.pdf"}');
    expect(net.calls.filter((call) => call.method === "GET")).toHaveLength(0);
  });

  it("escapes quotes in a search so a name cannot change the query", async () => {
    const { net, client } = signedIn({ "/files": () => ({ json: { files: [] } }) });
    await client.find("x' or name contains '");
    const queries = net.calls.map((call) => new URL(call.url).searchParams.get("q"));
    expect(queries).toContain("name contains 'x\\' or name contains \\'' and trashed = false");
    expect(escapeQuery("a\\b'c")).toBe("a\\\\b\\'c");
  });

  it("finds a newly shared item that Google's search does not return yet", async () => {
    const shared = { id: "folder-shared-1", name: "StackblitzReimbursements", mimeType: "application/vnd.google-apps.folder" };
    const other = { id: "file-other-001", name: "Org Chart.pdf", mimeType: "application/pdf" };
    const { client } = signedIn({
      "/files": (call) => {
        const q = new URL(call.url).searchParams.get("q") ?? "";
        // The search index knows nothing; the plain listing has both items.
        return { json: { files: q.startsWith("name contains") ? [] : [other, shared] } };
      },
    });
    expect((await client.find("reimbursements")).map((item) => item.name)).toEqual(["StackblitzReimbursements"]);
    expect(await client.find("budget")).toEqual([]);
  });

  it("returns an item once when both the search and the listing have it", async () => {
    const shared = { id: "folder-shared-1", name: "Receipts", mimeType: "application/vnd.google-apps.folder" };
    const { client } = signedIn({ "/files": () => ({ json: { files: [shared] } }) });
    expect(await client.find("Receipts")).toHaveLength(1);
  });

  it("passes Google's error reason and message through", async () => {
    const { client } = signedIn({
      "/files": () => ({ status: 404, json: { error: { code: 404, message: "File not found: x.", errors: [{ reason: "notFound" }] } } }),
    });
    const err = await client.list("folder-id-0001").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DriveError);
    expect(err).toMatchObject({ status: 404, code: "notFound", message: "File not found: x." });
  });

  it("maps folders and missing sizes", () => {
    expect(mapItem({ id: "f1", name: "Receipts", mimeType: "application/vnd.google-apps.folder" })).toMatchObject({ isFolder: true, size: null, parents: [] });
    expect(mapItem({ name: "no id" })).toBeNull();
  });
});

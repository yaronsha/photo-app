import { beforeEach, describe, expect, it, vi } from "vitest";

// Control who is signed in and whether they are admin, without real tokens.
const authState = { admin: true, email: "boss@x.com" };
vi.mock("./auth", () => ({
  verifyAuth: async () => ({ ok: true, claims: { email: authState.email } }),
  isAdmin: () => authState.admin,
}));

const { handleApi } = await import("./api");
const { checkKey, contentTypeFor, pythonUtcNow, rangeBounds, PhotoError } = await import("./photos");
import type { Db } from "./db";

const ORIGIN = "https://app.example";
const ID = "0011223344556677";

function makeCtx() {
  return { waitUntil: vi.fn() } as unknown as ExecutionContext & { waitUntil: ReturnType<typeof vi.fn> };
}

// Like R2: a Range header becomes an R2Range ({offset,length} or {suffix}),
// a length past the end is cut short, and a matching If-None-Match gives an
// object with no body.
function parseRange(h: string | null): R2Range | undefined {
  const m = h && /^bytes=(\d*)-(\d*)$/.exec(h);
  if (!m) return undefined;
  if (m[1] === "") return { suffix: Number(m[2]) };
  const offset = Number(m[1]);
  return m[2] === "" ? { offset } : { offset, length: Number(m[2]) - offset + 1 };
}

function makeBucket(objects: Record<string, { body: string; type?: string }>) {
  return {
    get: vi.fn(async (key: string, opts?: { range?: Headers; onlyIf?: Headers }) => {
      const o = objects[key];
      if (!o) return null;
      const meta = {
        size: o.body.length,
        httpEtag: '"etag"',
        httpMetadata: o.type ? { contentType: o.type } : {},
      };
      if (opts?.onlyIf?.get("If-None-Match") === '"etag"') return meta;
      const range = parseRange(opts?.range?.get("Range") ?? null);
      if (!range) return { ...meta, body: o.body };
      const { start, end } = rangeBounds(range, o.body.length);
      return { ...meta, range, body: o.body.slice(start, end + 1) };
    }),
    delete: vi.fn(async () => undefined),
  };
}

function fakeDb(handler: (sql: string, params: unknown[]) => unknown[]) {
  const calls: { sql: string; params: unknown[] }[] = [];
  const db: Db = {
    async query<T>(sql: string, params: unknown[] = []) {
      calls.push({ sql, params });
      return handler(sql, params) as T[];
    },
  };
  return { calls, runDb: <T>(fn: (db: Db) => Promise<T>) => fn(db) };
}

const forward = vi.fn(async () => new Response("container", { status: 299 }));
let cacheDelete: ReturnType<typeof vi.fn>;

beforeEach(() => {
  authState.admin = true;
  cacheDelete = vi.fn(async () => true);
  vi.stubGlobal("caches", { default: { delete: cacheDelete } });
  forward.mockClear();
});

describe("GET /photo/{id}", () => {
  const env = (bucket: unknown) => ({ HYPERDRIVE: { connectionString: "x" }, R2_THUMBS: bucket as R2Bucket });

  it("streams the original from R2 with its content type", async () => {
    const bucket = makeBucket({ "photos/2019/a.jpg": { body: "JPEGBYTES", type: "image/jpeg" } });
    const { runDb } = fakeDb(() => [{ storage_path: "photos/2019/a.jpg", hidden_at: null }]);
    const res = await handleApi(new Request(`${ORIGIN}/photo/${ID}`), env(bucket), makeCtx(), forward, runDb);
    expect(res!.status).toBe(200);
    expect(res!.headers.get("Content-Type")).toBe("image/jpeg");
    expect(res!.headers.get("Cache-Control")).toBe("private, max-age=3600");
    expect(res!.headers.get("X-Api-Backend")).toBe("worker");
    expect(await res!.text()).toBe("JPEGBYTES");
  });

  it("guesses the content type from the extension when R2 has none", async () => {
    const bucket = makeBucket({ "photos/b.HEIC": { body: "x" } });
    const { runDb } = fakeDb(() => [{ storage_path: "photos/b.HEIC", hidden_at: null }]);
    const res = await handleApi(new Request(`${ORIGIN}/photo/${ID}`), env(bucket), makeCtx(), forward, runDb);
    expect(res!.headers.get("Content-Type")).toBe("image/heic");
  });

  it("404s a hidden photo for a non-admin, and never caches it for an admin", async () => {
    const bucket = makeBucket({ "photos/a.jpg": { body: "x" } });
    const { runDb } = fakeDb(() => [{ storage_path: "photos/a.jpg", hidden_at: "2026-12-01T00:00:00+00:00" }]);
    authState.admin = false;
    let res = await handleApi(new Request(`${ORIGIN}/photo/${ID}`), env(bucket), makeCtx(), forward, runDb);
    expect(res!.status).toBe(404);
    expect(bucket.get).not.toHaveBeenCalled();
    authState.admin = true;
    res = await handleApi(new Request(`${ORIGIN}/photo/${ID}`), env(bucket), makeCtx(), forward, runDb);
    expect(res!.status).toBe(200);
    expect(res!.headers.get("Cache-Control")).toBe("private, no-store");
  });

  it("404s an unknown photo and missing bytes", async () => {
    const bucket = makeBucket({});
    let { runDb } = fakeDb(() => []);
    let res = await handleApi(new Request(`${ORIGIN}/photo/${ID}`), env(bucket), makeCtx(), forward, runDb);
    expect(await res!.json()).toEqual({ detail: "Photo not found" });
    ({ runDb } = fakeDb(() => [{ storage_path: "photos/gone.jpg", hidden_at: null }]));
    res = await handleApi(new Request(`${ORIGIN}/photo/${ID}`), env(bucket), makeCtx(), forward, runDb);
    expect(res!.status).toBe(404);
    expect(await res!.json()).toEqual({ detail: "Photo bytes not found" });
  });

  it("refuses storage keys outside photos/", async () => {
    const bucket = makeBucket({});
    for (const bad of ["thumbs/x.jpg", "photos/../secret", "photos\\x.jpg"]) {
      const { runDb } = fakeDb(() => [{ storage_path: bad, hidden_at: null }]);
      const res = await handleApi(new Request(`${ORIGIN}/photo/${ID}`), env(bucket), makeCtx(), forward, runDb);
      expect(res!.status).toBe(403);
    }
    expect(bucket.get).not.toHaveBeenCalled();
  });

  const ranged = async (range: string) => {
    const bucket = makeBucket({ "photos/v.mov": { body: "0123456789", type: "video/quicktime" } });
    const { runDb } = fakeDb(() => [{ storage_path: "photos/v.mov", hidden_at: null }]);
    const req = new Request(`${ORIGIN}/photo/${ID}`, { headers: { Range: range } });
    return (await handleApi(req, env(bucket), makeCtx(), forward, runDb))!;
  };

  it("answers byte ranges with the span R2 actually returned", async () => {
    for (const [range, cr, body] of [
      ["bytes=2-4", "bytes 2-4/10", "234"],
      ["bytes=-3", "bytes 7-9/10", "789"],
      ["bytes=6-", "bytes 6-9/10", "6789"],
      ["bytes=8-50", "bytes 8-9/10", "89"],
      ["bytes=-50", "bytes 0-9/10", "0123456789"],
    ]) {
      const res = await ranged(range);
      expect(res.status, range).toBe(206);
      expect(res.headers.get("Content-Range"), range).toBe(cr);
      expect(res.headers.get("Content-Length"), range).toBe(String(body.length));
      expect(await res.text(), range).toBe(body);
    }
  });

  it("answers 304 when If-None-Match matches", async () => {
    const bucket = makeBucket({ "photos/a.jpg": { body: "x", type: "image/jpeg" } });
    const { runDb } = fakeDb(() => [{ storage_path: "photos/a.jpg", hidden_at: null }]);
    const req = new Request(`${ORIGIN}/photo/${ID}`, { headers: { "If-None-Match": '"etag"' } });
    const res = await handleApi(req, env(bucket), makeCtx(), forward, runDb);
    expect(res!.status).toBe(304);
    expect(res!.headers.get("ETag")).toBe('"etag"');
  });

  it("sends nosniff and never a script-capable stored type", async () => {
    const bucket = makeBucket({
      "photos/a.jpg": { body: "x", type: "text/html" },
      "photos/b.png": { body: "x", type: "image/svg+xml" },
    });
    for (const [path, want] of [["photos/a.jpg", "image/jpeg"], ["photos/b.png", "image/png"]]) {
      const { runDb } = fakeDb(() => [{ storage_path: path, hidden_at: null }]);
      const res = await handleApi(new Request(`${ORIGIN}/photo/${ID}`), env(bucket), makeCtx(), forward, runDb);
      expect(res!.headers.get("Content-Type")).toBe(want);
      expect(res!.headers.get("X-Content-Type-Options")).toBe("nosniff");
    }
  });

  it("404s an id that isn't 16 hex characters, with no database work", async () => {
    const runDb = vi.fn();
    for (const bad of ["abc", "..%2Fsecret", "0011223344556677z"]) {
      const res = await handleApi(new Request(`${ORIGIN}/photo/${bad}`), env(makeBucket({})), makeCtx(), forward, runDb);
      expect(res!.status, bad).toBe(404);
    }
    expect(runDb).not.toHaveBeenCalled();
  });

  it("goes to the container when there is no R2 binding", async () => {
    const { runDb } = fakeDb(() => []);
    const res = await handleApi(
      new Request(`${ORIGIN}/photo/${ID}`), { HYPERDRIVE: { connectionString: "x" } }, makeCtx(), forward, runDb,
    );
    expect(res).toBeNull();
  });
});

describe("POST /photo/{id}/hide and /unhide", () => {
  const post = (action: string) => new Request(`${ORIGIN}/photo/${ID}/${action}`, { method: "POST" });

  it("refuses non-admins before opening a database connection", async () => {
    authState.admin = false;
    const runDb = vi.fn();
    const res = await handleApi(post("hide"), { HYPERDRIVE: { connectionString: "x" } }, makeCtx(), forward, runDb);
    expect(res!.status).toBe(403);
    expect(await res!.json()).toEqual({ detail: "admin only" });
    expect(runDb).not.toHaveBeenCalled();
  });

  it("404s a malformed id before opening a database connection", async () => {
    const runDb = vi.fn();
    const req = new Request(`${ORIGIN}/photo/..%2Fx/hide`, { method: "POST" });
    const res = await handleApi(req, { HYPERDRIVE: { connectionString: "x" } }, makeCtx(), forward, runDb);
    expect(res!.status).toBe(404);
    expect(runDb).not.toHaveBeenCalled();
  });

  it("hides: one UPDATE, deletes the stored thumb, purges the edge cache", async () => {
    const bucket = makeBucket({});
    const ctx = makeCtx();
    const { calls, runDb } = fakeDb(() => [{ hidden_at: "2026-12-07T00:00:00.000000+00:00" }]);
    const res = await handleApi(
      post("hide"), { HYPERDRIVE: { connectionString: "x" }, R2_THUMBS: bucket as unknown as R2Bucket }, ctx, forward, runDb,
    );
    expect(await res!.json()).toEqual({ id: ID, hidden: true });
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toMatch(/UPDATE photos/);
    expect(calls[0].params[0]).toBe(ID);
    expect(calls[0].params[2]).toBe("boss@x.com");
    expect(bucket.delete).toHaveBeenCalledWith(`thumbs/${ID}.jpg`);
    expect(cacheDelete).toHaveBeenCalledOnce();
    expect((cacheDelete.mock.calls[0][0] as Request).url).toBe(`${ORIGIN}/thumb/${ID}`);
  });

  it("still answers when the thumb delete fails (best effort)", async () => {
    const bucket = makeBucket({});
    bucket.delete.mockRejectedValueOnce(new Error("r2 down"));
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { runDb } = fakeDb(() => [{ hidden_at: "t" }]);
    const res = await handleApi(
      post("hide"), { HYPERDRIVE: { connectionString: "x" }, R2_THUMBS: bucket as unknown as R2Bucket }, makeCtx(), forward, runDb,
    );
    expect(res!.status).toBe(200);
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it("unhides without touching R2 or the cache", async () => {
    const bucket = makeBucket({});
    const { runDb } = fakeDb(() => [{ hidden_at: null }]);
    const res = await handleApi(
      post("unhide"), { HYPERDRIVE: { connectionString: "x" }, R2_THUMBS: bucket as unknown as R2Bucket }, makeCtx(), forward, runDb,
    );
    expect(await res!.json()).toEqual({ id: ID, hidden: false });
    expect(bucket.delete).not.toHaveBeenCalled();
    expect(cacheDelete).not.toHaveBeenCalled();
  });

  it("404s an unknown photo", async () => {
    const { runDb } = fakeDb(() => []);
    const res = await handleApi(post("hide"), { HYPERDRIVE: { connectionString: "x" } }, makeCtx(), forward, runDb);
    expect(res!.status).toBe(404);
  });

  it("falls back to the container when the database fails", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { runDb } = fakeDb(() => {
      throw new Error("db down");
    });
    const res = await handleApi(post("hide"), { HYPERDRIVE: { connectionString: "x" } }, makeCtx(), forward, runDb);
    expect(res!.status).toBe(299);
    err.mockRestore();
  });
});

describe("helpers", () => {
  it("checkKey matches _check_key", () => {
    expect(() => checkKey("photos/2019/a.jpg")).not.toThrow();
    expect(() => checkKey(null)).toThrow(PhotoError);
    expect(() => checkKey("")).toThrow(PhotoError);
  });

  it("contentTypeFor only trusts image/* and video/* (not SVG)", () => {
    expect(contentTypeFor("photos/a.jpg", "image/jpeg; charset=x")).toBe("image/jpeg");
    expect(contentTypeFor("photos/a.mp4", "video/mp4")).toBe("video/mp4");
    expect(contentTypeFor("photos/a.jpg", "text/html")).toBe("image/jpeg");
    expect(contentTypeFor("photos/a", "image/svg+xml")).toBe("application/octet-stream");
  });

  it("pythonUtcNow keeps Python's isoformat shape", () => {
    expect(pythonUtcNow(new Date("2026-12-07T22:25:40.123Z"))).toBe("2026-12-07T22:25:40.123000+00:00");
  });
});

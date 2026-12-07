import { describe, expect, it, vi } from "vitest";
import { handleApi, type ApiEnv } from "./api";
import type { Db } from "./db";

const ctx = { waitUntil: vi.fn() } as unknown as ExecutionContext;
const ORIGIN = "https://app.example";

// Auth disabled (no SUPABASE_URL) → everyone passes and counts as admin, like
// the Python app. The Hyperdrive binding only needs to exist for routing.
const env: ApiEnv = { HYPERDRIVE: { connectionString: "postgres://unused" } };

function fakeDb(rowsFor: (sql: string, params: unknown[]) => unknown[]) {
  const calls: { sql: string; params: unknown[] }[] = [];
  const db: Db = {
    async query<T>(sql: string, params: unknown[] = []) {
      calls.push({ sql, params });
      return rowsFor(sql, params) as T[];
    },
  };
  const runDb = <T>(fn: (db: Db) => Promise<T>) => fn(db);
  return { calls, runDb };
}

const forward = vi.fn(async () => new Response("from container", { status: 299 }));

async function call(path: string, init: RequestInit = {}, opts: { env?: ApiEnv; rows?: (sql: string) => unknown[] } = {}) {
  const { calls, runDb } = fakeDb((sql) => (opts.rows ? opts.rows(sql) : []));
  const res = await handleApi(new Request(ORIGIN + path, init), opts.env ?? env, ctx, forward, runDb);
  return { res, calls };
}

describe("handleApi routing", () => {
  it("steps aside when no Hyperdrive binding is configured", async () => {
    const { res, calls } = await call("/api/albums", {}, { env: {} });
    expect(res).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it("steps aside for paths it doesn't own", async () => {
    for (const path of ["/search?q=x", "/photo/0011223344556677", "/thumb/0011223344556677"]) {
      expect((await call(path)).res).toBeNull();
    }
  });

  it("steps aside for non-GET methods", async () => {
    expect((await call("/api/albums", { method: "POST" })).res).toBeNull();
  });

  it("lets X-Api-Backend: container force the Python path", async () => {
    const { res } = await call("/api/albums", { headers: { "X-Api-Backend": "container" } });
    expect(res).toBeNull();
  });

  it("serves /api/me and /auth/exchange from the token alone", async () => {
    let { res, calls } = await call("/api/me");
    // Auth disabled: claims are {} and everyone is admin, like require_auth.
    expect(await res!.json()).toEqual({ email: null, sub: null, auth_enabled: false, is_admin: true });
    expect(res!.headers.get("X-Api-Backend")).toBe("worker");
    expect(calls).toHaveLength(0);
    ({ res, calls } = await call("/auth/exchange", { method: "POST" }));
    expect(await res!.json()).toEqual({ ok: true, email: null });
    expect(calls).toHaveLength(0);
    // Wrong methods stay with the container (FastAPI's 405).
    expect((await call("/api/me", { method: "POST" })).res).toBeNull();
    expect((await call("/auth/exchange")).res).toBeNull();
  });

  it("serves /people from config.json without touching the database", async () => {
    const { res, calls } = await call("/people");
    expect(res!.status).toBe(200);
    expect(res!.headers.get("X-Api-Backend")).toBe("worker");
    const body = (await res!.json()) as { id: string; name: string }[];
    expect(body[0]).toEqual({ id: "yaron", name: "Yaron Shapira" });
    expect(Object.keys(body[0])).toEqual(["id", "name"]);
    expect(calls).toHaveLength(0);
  });

  it("returns 404 with a detail for an unknown album", async () => {
    const { res } = await call("/api/albums/nope");
    expect(res!.status).toBe(404);
    expect(await res!.json()).toEqual({ detail: "Album not found" });
  });

  it("returns 404 for an unknown photo", async () => {
    const { res } = await call("/photo/ffffffffffffffff/info");
    expect(res!.status).toBe(404);
    expect(await res!.json()).toEqual({ detail: "Photo not found" });
  });

  it("validates day, limit and offset on album photos", async () => {
    expect((await call("/api/albums/a/photos?day=2019-7-1")).res!.status).toBe(400);
    expect((await call("/api/albums/a/photos?day=2019-02-30")).res!.status).toBe(400);
    expect((await call("/api/albums/a/photos?day=0000-01-01")).res!.status).toBe(400);
    expect((await call("/api/albums/a/photos?limit=0")).res!.status).toBe(422);
    expect((await call("/api/albums/a/photos?limit=201")).res!.status).toBe(422);
    // Non-plain ints go to the container, which answers with its own 422 (or 200 for "5.0").
    expect((await call("/api/albums/a/photos?limit=abc")).res).toBeNull();
    expect((await call("/api/albums/a/photos?limit=5.0")).res).toBeNull();
    expect((await call("/api/albums/a/photos?offset=-1")).res!.status).toBe(422);
  });

  it("rejects bad params without opening a database connection", async () => {
    const runDb = vi.fn();
    const res = await handleApi(
      new Request(ORIGIN + "/api/albums/a/photos?limit=0"), env, ctx, forward, runDb,
    );
    expect(res!.status).toBe(422);
    expect(runDb).not.toHaveBeenCalled();
  });

  it("passes limit + 1 and offset to the album photos query", async () => {
    const { res, calls } = await call("/api/albums/alb%201/photos?limit=5&offset=10&day=2019-07-01");
    expect(res!.status).toBe(200);
    expect(await res!.json()).toEqual({ results: [], has_more: false });
    expect(calls[0].params).toEqual(["alb 1", "2019-07-01", 6, 10]);
  });

  it("treats an empty day like no day", async () => {
    const { calls } = await call("/api/albums/a/photos?day=");
    expect(calls[0].params).toEqual(["a", 101, 0]);
  });

  it("forwards to the container for a malformed path escape", async () => {
    expect((await call("/api/albums/%E0%A4%A")).res).toBeNull();
  });

  it("falls back to the container when the database fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { res } = await call("/api/albums", {}, {
      rows: () => {
        throw new Error("connection refused");
      },
    });
    expect(res!.status).toBe(299);
    expect(await res!.text()).toBe("from container");
    expect(error).toHaveBeenCalledOnce();
    error.mockRestore();
  });
});

describe("handleApi auth", () => {
  const authEnv: ApiEnv = { ...env, SUPABASE_URL: "https://example.supabase.co", ALLOWED_EMAILS: "a@x.com" };

  it("rejects a request with no token before any database work", async () => {
    const { res, calls } = await call("/api/albums", {}, { env: authEnv });
    expect(res!.status).toBe(401);
    expect(await res!.json()).toEqual({ detail: "missing bearer token" });
    expect(calls).toHaveLength(0);
  });

  it("rejects /people without a token too", async () => {
    const { res } = await call("/people", {}, { env: authEnv });
    expect(res!.status).toBe(401);
  });
});

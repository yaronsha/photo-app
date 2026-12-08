import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Control whether the caller is admin, without real tokens.
const authState = { admin: true };
vi.mock("./auth", () => ({
  verifyAuth: async () => ({ ok: true, claims: { email: "x@example.com" } }),
  isAdmin: () => authState.admin,
}));

const { EMBED_MODEL, handleApi } = await import("./api");
import config from "../config.json";
const { decodeFloat32, nextDay, openAiEmbed, vectorLiteral } = await import("./search");
import type { Db } from "./db";

const ORIGIN = "https://app.example";
const ENV = { HYPERDRIVE: { connectionString: "x" }, OPENAI_API_KEY: "sk-test" };
const ctx = { waitUntil: () => undefined } as unknown as ExecutionContext;

function fakeDb(handler: (sql: string, params: unknown[]) => unknown[] = () => []) {
  const calls: { sql: string; params: unknown[] }[] = [];
  const db: Db = {
    async query<T>(sql: string, params: unknown[] = []) {
      calls.push({ sql, params });
      return handler(sql, params) as T[];
    },
  };
  const runDb = vi.fn(<T>(fn: (db: Db) => Promise<T>) => fn(db));
  return { calls, runDb };
}

async function get(
  qs: string,
  opts: { env?: object; db?: ReturnType<typeof fakeDb>; embed?: (t: string) => Promise<number[]> } = {},
) {
  const db = opts.db ?? fakeDb();
  const embed = vi.fn(opts.embed ?? (async () => [0.5, 0.25]));
  const res = await handleApi(
    new Request(`${ORIGIN}/search?${qs}`),
    (opts.env ?? ENV) as never,
    ctx, db.runDb,
    () => embed,
  );
  return { res, db, embed };
}

beforeEach(() => {
  authState.admin = true;
});

describe("GET /search on the Worker", () => {
  it("returns nothing, with no database work, when there is nothing to search", async () => {
    const { res, db } = await get("");
    expect(await res!.json()).toEqual({ results: [], has_more: false });
    expect(db.calls).toHaveLength(0);
    expect(res!.headers.get("X-Api-Backend")).toBe("worker");
  });

  it("embeds the raw query and ranks by cosine distance", async () => {
    const db = fakeDb((sql) => {
      if (sql.includes("count(*)")) return [{ count: "10" }];
      if (sql.includes("<=>")) return [{ photo_id: "p2", dist: 0.25 }, { photo_id: "p1", dist: 0.5 }];
      if (sql.includes("FROM photos")) {
        return [{ id: "p1", hidden_at: null }, { id: "p2", hidden_at: null }];
      }
      return [];
    });
    const { res, embed } = await get("q=%20beach%20", { db });
    expect(embed).toHaveBeenCalledWith(" beach ");
    const body = await res!.json();
    expect(body.results.map((r: { id: string; score: number }) => [r.id, r.score])).toEqual([
      ["p2", 0.75],
      ["p1", 0.5],
    ]);
    const vec = db.calls.find((c) => c.sql.includes("<=>"))!;
    expect(vec.params[0]).toBe("[0.5,0.25]");
    // No filter but the default docs filter: overfetch 4x, capped at 200 and the row count.
    expect(vec.params.at(-1)).toBe(10);
  });

  it("answers 503 when the OpenAI call fails", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { res } = await get("q=beach", {
      embed: async () => {
        throw new Error("openai down");
      },
    });
    expect(res!.status).toBe(503);
    err.mockRestore();
  });

  it("makes no OpenAI call when there is no database binding", async () => {
    const { res, embed } = await get("q=beach", { env: { OPENAI_API_KEY: "sk-test" } });
    expect(res!.status).toBe(503);
    expect(embed).not.toHaveBeenCalled();
  });

  it("answers 503 for a query when OPENAI_API_KEY is missing", async () => {
    const { res, db } = await get("q=beach", { env: { HYPERDRIVE: { connectionString: "x" } } });
    expect(res!.status).toBe(503);
    expect(await res!.json()).toEqual({ detail: "search is not configured" });
    expect(db.runDb).not.toHaveBeenCalled();
  });

  it("serves browse (no query) without an OpenAI key", async () => {
    const { res, embed } = await get("date_from=2019-01-01", { env: { HYPERDRIVE: { connectionString: "x" } } });
    expect(res!.status).toBe(200);
    expect(embed).not.toHaveBeenCalled();
  });

  it("rejects spellings only Python took (other ISO dates, odd booleans)", async () => {
    const cases: [string, number][] = [
      ["date_from=20190701", 400],
      ["date_to=2019-W01-1", 400],
      ["date_to=9999-12-31", 400],
      ["include_docs=maybe", 422],
    ];
    for (const [qs, status] of cases) {
      const { res, db } = await get(qs);
      expect(res!.status, qs).toBe(status);
      expect(db.runDb, qs).not.toHaveBeenCalled();
    }
  });

  it("accepts pydantic's boolean words", async () => {
    for (const v of ["true", "1", "YES", "on", "false", "0", "no", "off"]) {
      const { res } = await get(`include_docs=${v}&date_from=2019-01-01`);
      expect(res!.status, v).toBe(200);
    }
  });

  it("validates like the Python endpoint, before any database connection", async () => {
    const cases: [string, number, unknown][] = [
      ["date_from=2019-02-30", 400, "invalid date_from: expected YYYY-MM-DD"],
      ["date_to=0000-01-01", 400, "invalid date_to: expected YYYY-MM-DD"],
      ["people_mode=some&person_id=noa", 400, "people_mode must be 'any' or 'all'"],
      ["hidden=all", 400, "hidden must be 'exclude' or 'only'"],
      ["limit=0&q=x", 422, "limit must be between 1 and 200"],
      ["offset=-1&q=x", 422, "offset must be between 0 and Infinity"],
    ];
    for (const [qs, status, detail] of cases) {
      const { res, db, embed } = await get(qs);
      expect(res!.status, qs).toBe(status);
      expect((await res!.json()).detail, qs).toBe(detail);
      expect(db.runDb, qs).not.toHaveBeenCalled();
      expect(embed, qs).not.toHaveBeenCalled();
    }
  });

  it("403s hidden=only for a non-admin before any database or OpenAI work", async () => {
    authState.admin = false;
    const { res, db, embed } = await get("hidden=only&q=x");
    expect(res!.status).toBe(403);
    expect(await res!.json()).toEqual({ detail: "admin only" });
    expect(db.runDb).not.toHaveBeenCalled();
    expect(embed).not.toHaveBeenCalled();
  });

  it("takes the last value of a repeated scalar param, like Starlette", async () => {
    const { res, db } = await get("hidden=nope&hidden=only");
    expect(res!.status).toBe(200);
    expect(db.calls[0].sql).toContain("hidden_at IS NOT NULL");
  });

  it("skips the OpenAI call for an empty album, like Python", async () => {
    const { res, embed } = await get("q=x&album_id=empty");
    expect(await res!.json()).toEqual({ results: [], has_more: false });
    expect(embed).not.toHaveBeenCalled();
  });

});

describe("search helpers", () => {
  it("embeds with the model in config.json, like the indexer", () => {
    expect(EMBED_MODEL).toBe(config.embed_model);
  });

  it("sends the configured model to OpenAI by default", async () => {
    const f = new Float32Array([1]);
    const fetchMock = vi.fn(async () =>
      Response.json({ data: [{ embedding: btoa(String.fromCharCode(...new Uint8Array(f.buffer))) }] }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const db = fakeDb((sql) => (sql.includes("count(*)") ? [{ count: "0" }] : []));
    await handleApi(new Request(`${ORIGIN}/search?q=x`), ENV as never, ctx, db.runDb);
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string).model).toBe(config.embed_model);
    vi.unstubAllGlobals();
  });

  it("takes only plain-digit ints (422 otherwise) and reads the last value", async () => {
    for (const qs of ["limit=5.0", "limit=%2B5", "offset=%205%20", "limit=1_0"]) {
      const { res } = await get(`${qs}&date_from=2019-01-01`);
      expect(res!.status, qs).toBe(422);
    }
    const db = fakeDb();
    await get("limit=10&limit=20&date_from=2019-01-01", { db });
    expect(db.calls[0].params.slice(-2)).toEqual([21, 0]);
  });

  it("nextDay matches date + timedelta(days=1)", () => {
    expect(nextDay("2019-12-31")).toBe("2020-01-01");
    expect(nextDay("2024-02-28")).toBe("2024-02-29");
    expect(nextDay("0999-12-31")).toBe("1000-01-01");
  });

  it("decodeFloat32 reads little-endian float32 like the Python SDK", () => {
    const f = new Float32Array([0.1, -2.5, 1e-7]);
    const b64 = btoa(String.fromCharCode(...new Uint8Array(f.buffer)));
    expect(decodeFloat32(b64)).toEqual([Math.fround(0.1), -2.5, Math.fround(1e-7)]);
  });

  it("vectorLiteral writes pgvector text with shortest round-trip floats", () => {
    expect(vectorLiteral([Math.fround(0.1), 0, -1.5])).toBe("[0.10000000149011612,0,-1.5]");
  });

  describe("openAiEmbed", () => {
    afterEach(() => vi.unstubAllGlobals());

    it("asks for base64 text-embedding-3-small and decodes it", async () => {
      const f = new Float32Array([0.25, -0.5]);
      const fetchMock = vi.fn(async () =>
        Response.json({ data: [{ embedding: btoa(String.fromCharCode(...new Uint8Array(f.buffer))) }] }),
      );
      vi.stubGlobal("fetch", fetchMock);
      expect(await openAiEmbed("sk-test", "text-embedding-3-small")("beach")).toEqual([0.25, -0.5]);
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe("https://api.openai.com/v1/embeddings");
      expect(JSON.parse(init.body as string)).toEqual({
        model: "text-embedding-3-small",
        input: "beach",
        encoding_format: "base64",
      });
      expect((init.headers as Record<string, string>).Authorization).toBe("Bearer sk-test");
    });

    it("throws on an HTTP error (the request then gets a 503)", async () => {
      vi.stubGlobal("fetch", vi.fn(async () => new Response("no", { status: 429 })));
      await expect(openAiEmbed("k", "m")("x")).rejects.toThrow("HTTP 429");
    });
  });
});

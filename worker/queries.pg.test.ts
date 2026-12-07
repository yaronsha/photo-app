// Parity with the Python API: runs the Worker queries over the shared fixture
// (tests/fixtures/worker_parity/seed.sql) and compares with the golden file
// the Python side also must produce (tests/test_worker_parity.py).
//
// Needs a Postgres with pgvector and the app schema from the Alembic
// migrations (`DATABASE_URL_DIRECT=<url> uv run alembic upgrade head` once).
// Point TEST_POSTGRES_URL at that scratch database; the test empties the app
// tables before and after. Skipped when the variable is unset.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Db } from "./db";
import { albumPhotos, getAlbum, listAlbums, photoInfo } from "./queries";
import { search } from "./search";

// Mirrors fake_embedding in tests/test_worker_parity.py.
function fakeEmbedding(text: string): number[] {
  const vec = new Array(1536).fill(0);
  for (const part of text.replace(/^v:/, "").split(",")) {
    const [axis, weight] = part.split("=");
    vec[Number(axis) - 1] = Number(weight);
  }
  return vec;
}

const FIXTURES = join(__dirname, "..", "tests", "fixtures", "worker_parity");
const rawUrl = process.env.TEST_POSTGRES_URL;
// The Python side uses SQLAlchemy URLs (postgresql+psycopg://); pg wants plain.
const url = rawUrl?.replace(/^postgresql\+\w+:/, "postgresql:");

type Case = { kind: string; args: Record<string, unknown>; result: unknown };
const expected: Record<string, Case> = JSON.parse(
  readFileSync(join(FIXTURES, "expected.json"), "utf-8"),
);

// Same normalization as _normalize in tests/test_worker_parity.py.
function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = normalize(v);
    const people = out.people;
    if (
      Array.isArray(people) &&
      people.every((p) => p && typeof p === "object" && !("count" in p))
    ) {
      out.people = [...(people as { id: string }[])].sort((a, b) =>
        a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
      );
    }
    return out;
  }
  return value;
}

describe.skipIf(!url)("worker queries match the Python golden file", () => {
  let client: Client;
  const db: Db = {
    async query<T>(text: string, params: unknown[] = []) {
      return (await client.query(text, params)).rows as T[];
    },
  };

  beforeAll(async () => {
    client = new Client({ connectionString: url });
    await client.connect();
    await client.query(
      "TRUNCATE photo_albums, albums, photo_people, people, embeddings, photos CASCADE",
    );
    await client.query(readFileSync(join(FIXTURES, "seed.sql"), "utf-8"));
  });

  afterAll(async () => {
    await client?.query(
      "TRUNCATE photo_albums, albums, photo_people, people, embeddings, photos CASCADE",
    );
    await client?.end();
  });

  async function run(c: Case): Promise<unknown> {
    const a = c.args as Record<string, never>;
    switch (c.kind) {
      case "list_albums":
        return listAlbums(db);
      case "get_album":
        return getAlbum(db, a.album_id);
      case "album_photos":
        return albumPhotos(db, a.album_id, {
          day: a.day ?? null,
          limit: a.limit,
          offset: a.offset,
        });
      case "photo_info":
        return photoInfo(db, a.photo_id, a.admin);
      case "search": {
        const s = c.args as Record<string, unknown>;
        return search(
          db,
          {
            q: (s.q as string) ?? null,
            limit: (s.limit as number) ?? 50,
            offset: (s.offset as number) ?? 0,
            dateFrom: (s.date_from as string) ?? null,
            dateTo: (s.date_to as string) ?? null,
            personIds: (s.person_ids as string[]) ?? [],
            peopleMode: (s.people_mode as "any" | "all") ?? "any",
            includeDocs: (s.include_docs as boolean) ?? false,
            hidden: (s.hidden as "exclude" | "only") ?? "exclude",
            albumId: (s.album_id as string) ?? null,
          },
          async (text) => fakeEmbedding(text),
        );
      }
      default:
        throw new Error(`unknown case kind ${c.kind}`);
    }
  }

  for (const [name, c] of Object.entries(expected)) {
    it(name, async () => {
      const actual = JSON.parse(JSON.stringify(normalize(await run(c))));
      expect(actual).toEqual(c.result);
    });
  }
});

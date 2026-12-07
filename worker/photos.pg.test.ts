// setHidden's SQL against a real, Alembic-migrated Postgres (see
// queries.pg.test.ts for setup). Skipped when TEST_POSTGRES_URL is unset.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Db } from "./db";
import { setHidden } from "./photos";
import { photoInfo } from "./queries";

const FIXTURES = join(__dirname, "..", "tests", "fixtures", "worker_parity");
const url = process.env.TEST_POSTGRES_URL?.replace(/^postgresql\+\w+:/, "postgresql:");
const TRUNCATE = "TRUNCATE photo_albums, albums, photo_people, people, embeddings, photos CASCADE";

describe.skipIf(!url)("setHidden on Postgres", () => {
  let client: Client;
  const db: Db = {
    async query<T>(text: string, params: unknown[] = []) {
      return (await client.query(text, params)).rows as T[];
    },
  };
  const ctx = { waitUntil: vi.fn() } as unknown as ExecutionContext;
  const row = async (id: string) =>
    (await client.query("SELECT hidden_at, hidden_by FROM photos WHERE id = $1", [id])).rows[0];

  beforeAll(async () => {
    vi.stubGlobal("caches", { default: { delete: vi.fn(async () => true) } });
    client = new Client({ connectionString: url });
    await client.connect();
    await client.query(TRUNCATE);
    await client.query(readFileSync(join(FIXTURES, "seed.sql"), "utf-8"));
  });

  afterAll(async () => {
    await client?.query(TRUNCATE);
    await client?.end();
  });

  it("hides, records who, and is idempotent", async () => {
    const id = "a000000000000001";
    expect(await setHidden(db, undefined, ctx, "https://x", id, true, "boss@x.com")).toEqual({ id, hidden: true });
    const first = await row(id);
    expect(first.hidden_by).toBe("boss@x.com");
    expect(first.hidden_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}\+00:00$/);

    // A second hide by someone else keeps the original time and person.
    await setHidden(db, undefined, ctx, "https://x", id, true, "other@x.com");
    expect(await row(id)).toEqual(first);

    // Non-admins can no longer see it.
    expect(await photoInfo(db, id, false)).toBeNull();
  });

  it("unhides and clears who hid it", async () => {
    const id = "a000000000000004"; // hidden in the seed
    expect(await setHidden(db, undefined, ctx, "https://x", id, false, "boss@x.com")).toEqual({ id, hidden: false });
    expect(await row(id)).toEqual({ hidden_at: null, hidden_by: null });
    expect(await photoInfo(db, id, false)).not.toBeNull();
  });

  it("404s an unknown photo", async () => {
    await expect(setHidden(db, undefined, ctx, "https://x", "ffffffffffffffff", true, null)).rejects.toThrow(
      "Photo not found",
    );
  });
});

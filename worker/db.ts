// Postgres access for the Worker-side API.
//
// Prod reaches Supabase through a Hyperdrive binding (pooled, near the DB).
// There is deliberately no direct-connection fallback: without the binding the
// Worker API is off and every request goes to the container as before, so
// merging this code changes nothing in prod until Hyperdrive is configured.
//
// One client per request, closed after the response (Cloudflare's Hyperdrive
// guidance: never share a client across requests).
//
// The Hyperdrive config must be created with query caching OFF
// (`--caching-disabled`): hide/unhide write to the same database, and a
// cached read (photo info, album photos, originals) would show a just-hidden
// photo again for up to a minute (docs/DEVELOPMENT.md).
import { Client } from "pg";

export interface DbEnv {
  HYPERDRIVE?: { connectionString: string };
}

/** The tiny query surface the API code needs. Lets tests swap in a fake. */
export interface Db {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T[]>;
}

export const CONNECT_TIMEOUT_MS = 3000;
export const QUERY_TIMEOUT_MS = 5000;

export function dbConfigured(env: DbEnv): boolean {
  return Boolean(env.HYPERDRIVE?.connectionString);
}

/** Open a client, run `fn`, and close the client in the background. */
export async function withDb<T>(
  env: DbEnv,
  ctx: ExecutionContext,
  fn: (db: Db) => Promise<T>,
): Promise<T> {
  const connectionString = env.HYPERDRIVE?.connectionString;
  if (!connectionString) throw new Error("HYPERDRIVE binding is not configured");
  // pg's defaults wait forever. A stalled connect or query must become an
  // error, so handleApi falls back to the container instead of hanging.
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    query_timeout: QUERY_TIMEOUT_MS,
  });
  await client.connect();
  const db: Db = {
    async query<R>(text: string, params: unknown[] = []) {
      const res = await client.query(text, params);
      return res.rows as R[];
    },
  };
  try {
    return await fn(db);
  } finally {
    ctx.waitUntil(client.end().catch(() => undefined));
  }
}

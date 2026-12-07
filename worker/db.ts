// Postgres access for the Worker-side API.
//
// Prod reaches Supabase through a Hyperdrive binding (pooled, near the DB).
// There is deliberately no direct-connection fallback: without the binding the
// Worker API is off and every request goes to the container as before, so
// merging this code changes nothing in prod until Hyperdrive is configured.
//
// One client per request, closed after the response (Cloudflare's Hyperdrive
// guidance: never share a client across requests).
import { Client } from "pg";

export interface DbEnv {
  HYPERDRIVE?: { connectionString: string };
}

/** The tiny query surface the API code needs. Lets tests swap in a fake. */
export interface Db {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T[]>;
}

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
  const client = new Client({ connectionString });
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

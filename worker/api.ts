// Worker-side API: the endpoints that have moved out of the Python container.
//
// Moved so far: GET /search, /people, /api/me, /api/albums, /api/albums/{id},
// /api/albums/{id}/photos, /photo/{id}/info, GET /photo/{id} (the original,
// streamed from R2), POST /photo/{id}/hide and /unhide (admin), and
// POST /auth/exchange. /thumb/* is in thumb.ts: a thumb missing from R2 is
// made on the Worker (thumbgen.ts) and goes to the container only when that
// can't (no Images binding, a non-image or an original over 20 MB, Images
// can't read the file, a database error).
//
// Safety valves while the port is in progress:
// - No HYPERDRIVE binding → this handler steps aside (returns null) and the
//   container serves the request exactly as before.
// - A database error on a moved endpoint → logged, then the request is
//   retried on the container, so a Worker bug degrades to today's behavior.
// - `X-Api-Backend: container` on a request skips the Worker path, for
//   side-by-side checks against the Python responses.
// Responses from this path carry `X-Api-Backend: worker`.
import config from "../config.json";
import { authEnabled, isAdmin, verifyAuth, type AuthEnv } from "./auth";
import { dbConfigured, withDb, type Db, type DbEnv } from "./db";
import { PhotoError, servePhoto, setHidden } from "./photos";
import { albumPhotos, getAlbum, listAlbums, photoInfo } from "./queries";
import { openAiEmbed, search, type Embed, type SearchParams } from "./search";

export interface ApiEnv extends AuthEnv, DbEnv {
  /** The photos bucket (originals under photos/, thumbs under thumbs/). */
  R2_THUMBS?: R2Bucket;
  /** For the /search query embedding (same secret the container uses). */
  OPENAI_API_KEY?: string;
}

type MakeEmbed = (apiKey: string) => Embed;

// The same model the indexer embedded photos with (config.json embed_model,
// read by app/config.py), so query vectors stay comparable after a change.
export const EMBED_MODEL: string =
  (config as { embed_model?: string }).embed_model || "text-embedding-3-small";

type Forward = (request: Request) => Response | Promise<Response>;

const ALBUM_RE = /^\/api\/albums\/([^/]+)$/;
const ALBUM_PHOTOS_RE = /^\/api\/albums\/([^/]+)\/photos$/;
const PHOTO_INFO_RE = /^\/photo\/([^/]+)\/info$/;
const PHOTO_RE = /^\/photo\/([^/]+)$/;
const HIDE_RE = /^\/photo\/([^/]+)\/(hide|unhide)$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
// Photo ids are sha256[:16] (the same check as thumb.ts). Ids reach R2 keys
// and cache keys, so anything else is turned away before any lookup.
const PHOTO_ID_RE = /^[0-9a-f]{16}$/;

class HttpError extends Error {
  constructor(public status: number, public detail: string) {
    super(detail);
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "X-Api-Backend": "worker" },
  });
}

/** A real calendar date in YYYY-MM-DD form, like Python's date.fromisoformat. */
function isIsoDay(value: string): boolean {
  if (!DAY_RE.test(value) || value.startsWith("0000")) return false; // Python has no year 0
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/** The last value of a repeated scalar param, like Starlette's QueryParams. */
function lastParam(url: URL, name: string): string | null {
  const all = url.searchParams.getAll(name);
  return all.length ? all[all.length - 1] : null;
}

/** False when an int param is spelled in a way only pydantic accepts
 *  ("5.0", "+5", " 5 ", "1_0"): the request then goes to the container. */
function plainInts(url: URL, ...names: string[]): boolean {
  return names.every((n) => {
    const v = lastParam(url, n);
    return v === null || /^-?\d+$/.test(v);
  });
}

/** An integer query param in [min, max], or the default when absent.
 *  Out of range → 422, like FastAPI's Query(ge=, le=) validation. */
function intParam(url: URL, name: string, dflt: number, min: number, max = Infinity): number {
  const raw = lastParam(url, name);
  if (raw === null) return dflt;
  if (!/^-?\d+$/.test(raw)) throw new HttpError(422, `${name} must be an integer`);
  const n = Number(raw);
  if (n < min || n > max) throw new HttpError(422, `${name} must be between ${min} and ${max}`);
  return n;
}

/** decodeURIComponent, or null for a malformed escape (the request then
 *  goes to the container, which answers it as it always has). */
function decodeSegment(seg: string): string | null {
  try {
    return decodeURIComponent(seg);
  } catch {
    return null;
  }
}

type Handler = (
  db: Db,
  claims: Record<string, unknown>,
  env: ApiEnv,
  extra: { ctx: ExecutionContext; request: Request; url: URL },
) => Promise<Response>;
// Matched by path alone; called after auth to check the caller and read and
// validate the query params (may throw HttpError), then return the DB work.
// So a bad param or a non-admin never opens a database connection.
type Route = (url: URL, claims: Record<string, unknown>, env: ApiEnv) => Handler;

function checkPhotoId(photoId: string): void {
  if (!PHOTO_ID_RE.test(photoId)) throw new HttpError(404, "Photo not found");
}

// pydantic's bool parsing for query params (FastAPI): anything else is a 422,
// which the container answers.
const TRUE_WORDS = new Set(["1", "on", "t", "true", "y", "yes"]);
const FALSE_WORDS = new Set(["0", "off", "f", "false", "n", "no"]);



/** GET /search. Anything the port doesn't answer exactly like Python (other
 *  ISO date spellings, odd booleans, no OpenAI key) returns null and goes to
 *  the container. */
function searchRoute(url: URL, env: ApiEnv, makeEmbed: MakeEmbed): Route | null {
  if (!plainInts(url, "limit", "offset")) return null;
  const q = lastParam(url, "q");
  const hasQuery = !!(q && q.trim());
  if (hasQuery && !env.OPENAI_API_KEY) return null;

  const rawDocs = lastParam(url, "include_docs");
  let includeDocs = false;
  if (rawDocs !== null) {
    const v = rawDocs.toLowerCase();
    if (TRUE_WORDS.has(v)) includeDocs = true;
    else if (!FALSE_WORDS.has(v)) return null;
  }
  const dateFrom = lastParam(url, "date_from") || null;
  const dateTo = lastParam(url, "date_to") || null;
  // date.fromisoformat also takes 20190701 and week dates; leave those to Python.
  // 9999-12-31 + 1 day overflows in Python, so leave that to it too.
  for (const d of [dateFrom, dateTo]) if (d !== null && !DAY_RE.test(d)) return null;
  if (dateTo === "9999-12-31") return null;

  return (u, claims, e) => {
    const limit = intParam(u, "limit", 50, 1, 200);
    const offset = intParam(u, "offset", 0, 0);
    if (dateFrom && !isIsoDay(dateFrom)) throw new HttpError(400, "invalid date_from: expected YYYY-MM-DD");
    if (dateTo && !isIsoDay(dateTo)) throw new HttpError(400, "invalid date_to: expected YYYY-MM-DD");
    const peopleMode = lastParam(u, "people_mode") ?? "any";
    if (peopleMode !== "any" && peopleMode !== "all") {
      throw new HttpError(400, "people_mode must be 'any' or 'all'");
    }
    const hidden = lastParam(u, "hidden") ?? "exclude";
    if (hidden !== "exclude" && hidden !== "only") {
      throw new HttpError(400, "hidden must be 'exclude' or 'only'");
    }
    if (hidden === "only" && !isAdmin(claims, e)) throw new HttpError(403, "admin only");
    const params: SearchParams = {
      q,
      limit,
      offset,
      dateFrom,
      dateTo,
      personIds: u.searchParams.getAll("person_id"),
      peopleMode,
      includeDocs,
      hidden,
      albumId: lastParam(u, "album_id") || null,
    };
    let embed: Embed = (text) => makeEmbed(e.OPENAI_API_KEY as string)(text);
    if (hasQuery && !params.albumId) {
      // Start the OpenAI call now so it overlaps the database connect. (With
      // an album, Python skips the call for an empty album, so wait there.)
      const early = embed(q as string);
      early.catch(() => undefined); // surfaced when awaited below
      embed = () => early;
    }
    return async (db) => json(await search(db, params, embed));
  };
}

function matchRoute(request: Request, url: URL, env: ApiEnv, makeEmbed: MakeEmbed): Route | null {
  const path = url.pathname;

  if (request.method === "GET" && path === "/search") return searchRoute(url, env, makeEmbed);

  if (request.method === "POST") {
    const h = HIDE_RE.exec(path);
    if (!h) return null;
    const photoId = decodeSegment(h[1]);
    if (photoId === null) return null;
    const hide = h[2] === "hide";
    return (_u, claims, e) => {
      if (!isAdmin(claims, e)) throw new HttpError(403, "admin only");
      checkPhotoId(photoId);
      const email = typeof claims.email === "string" ? claims.email : null;
      return async (db, _c, env2, { ctx, url: u }) =>
        json(await setHidden(db, env2.R2_THUMBS, ctx, u.origin, photoId, hide, email));
    };
  }
  if (request.method !== "GET") return null;

  if (path === "/api/albums") {
    return () => async (db) => json(await listAlbums(db));
  }
  let m = ALBUM_PHOTOS_RE.exec(path);
  if (m) {
    const albumId = decodeSegment(m[1]);
    if (albumId === null || !plainInts(url, "limit", "offset")) return null;
    return (u) => {
      const day = u.searchParams.get("day") || null;
      if (day && !isIsoDay(day)) throw new HttpError(400, "invalid day: expected YYYY-MM-DD");
      const limit = intParam(u, "limit", 100, 1, 200);
      const offset = intParam(u, "offset", 0, 0);
      return async (db) => json(await albumPhotos(db, albumId, { day, limit, offset }));
    };
  }
  m = ALBUM_RE.exec(path);
  if (m) {
    const albumId = decodeSegment(m[1]);
    if (albumId === null) return null;
    return () => async (db) => {
      const album = await getAlbum(db, albumId);
      if (!album) throw new HttpError(404, "Album not found");
      return json(album);
    };
  }
  m = PHOTO_INFO_RE.exec(path);
  if (m) {
    const photoId = decodeSegment(m[1]);
    if (photoId === null) return null;
    return () => async (db, claims, env) => {
      const info = await photoInfo(db, photoId, isAdmin(claims, env));
      if (!info) throw new HttpError(404, "Photo not found");
      return json(info);
    };
  }
  m = PHOTO_RE.exec(path);
  if (m && env.R2_THUMBS) {
    const photoId = decodeSegment(m[1]);
    if (photoId === null) return null;
    const bucket = env.R2_THUMBS;
    return () => {
      checkPhotoId(photoId);
      return async (db, claims, e, { request: req }) =>
        servePhoto(db, bucket, photoId, isAdmin(claims, e), req);
    };
  }
  return null;
}

/** Serve a moved endpoint, or return null to let the caller forward the
 *  request to the container. */
export async function handleApi(
  request: Request,
  env: ApiEnv,
  ctx: ExecutionContext,
  forwardToContainer: Forward,
  // Injected in tests; prod opens a Hyperdrive client per request.
  runDb: <T>(fn: (db: Db) => Promise<T>) => Promise<T> = (fn) => withDb(env, ctx, fn),
  makeEmbed: MakeEmbed = (key) => openAiEmbed(key, EMBED_MODEL),
): Promise<Response | null> {
  if (!dbConfigured(env)) return null;
  if (request.headers.get("X-Api-Backend") === "container") return null;

  const url = new URL(request.url);
  // The family list comes from config.json, so it needs no database.
  if (request.method === "GET" && url.pathname === "/people") {
    const auth = await verifyAuth(request, env);
    if (!auth.ok) return json({ detail: auth.detail }, auth.status);
    return json(config.people.map((p) => ({ id: p.id, name: p.name })));
  }

  // Who is signed in: from the verified token alone, no database.
  const identity =
    (request.method === "GET" && url.pathname === "/api/me") ||
    (request.method === "POST" && url.pathname === "/auth/exchange");
  if (identity) {
    const auth = await verifyAuth(request, env);
    if (!auth.ok) return json({ detail: auth.detail }, auth.status);
    const email = auth.claims.email ?? null;
    if (url.pathname === "/auth/exchange") return json({ ok: true, email });
    return json({
      email,
      sub: auth.claims.sub ?? null,
      auth_enabled: authEnabled(env),
      is_admin: isAdmin(auth.claims, env),
    });
  }

  const route = matchRoute(request, url, env, makeEmbed);
  if (!route) return null;

  const auth = await verifyAuth(request, env);
  if (!auth.ok) return json({ detail: auth.detail }, auth.status);

  let handler: Handler;
  try {
    handler = route(url, auth.claims, env);
  } catch (err) {
    if (err instanceof HttpError) return json({ detail: err.detail }, err.status);
    throw err;
  }

  try {
    return await runDb((db) => handler(db, auth.claims, env, { ctx, request, url }));
  } catch (err) {
    if (err instanceof HttpError || err instanceof PhotoError) {
      return json({ detail: err.detail }, err.status);
    }
    console.error(
      JSON.stringify({
        msg: "worker api failed, falling back to container",
        path: url.pathname,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return forwardToContainer(request);
  }
}

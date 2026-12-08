// The photo app's API, served by the Worker. (It was a Python FastAPI app in
// a Cloudflare Container; app/api/main.py is kept as the reference the
// parity tests check this against.)
//
// Endpoints: GET /search, /people, /api/me, /api/albums, /api/albums/{id},
// /api/albums/{id}/photos, /photo/{id}/info, GET /photo/{id} (the original,
// streamed from R2), POST /photo/{id}/hide and /unhide (admin),
// POST /auth/exchange. /thumb/* is in thumb.ts.
//
// Errors are FastAPI-shaped ({"detail": "..."}). A database or OpenAI
// failure is logged and answered with 503.
// Responses carry `X-Api-Backend: worker`.
import config from "../config.json";
import { authEnabled, isAdmin, verifyAuth, type AuthEnv } from "./auth";
import { dbConfigured, withDb, type Db, type DbEnv } from "./db";
import { PhotoError, servePhoto, setHidden } from "./photos";
import { albumPhotos, getAlbum, listAlbums, photoInfo } from "./queries";
import { openAiEmbed, search, type Embed, type SearchParams } from "./search";

export interface ApiEnv extends AuthEnv, DbEnv {
  /** The photos bucket (originals under photos/, thumbs under thumbs/). */
  R2_THUMBS?: R2Bucket;
  /** For the /search query embedding. */
  OPENAI_API_KEY?: string;
}

type MakeEmbed = (apiKey: string) => Embed;

// The same model the indexer embedded photos with (config.json embed_model,
// read by app/config.py), so query vectors stay comparable after a change.
export const EMBED_MODEL: string =
  (config as { embed_model?: string }).embed_model || "text-embedding-3-small";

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

/** decodeURIComponent, or null for a malformed escape (answered 404). */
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

/** A route that only fails, still after auth (so it leaks nothing). */
function reject(status: number, detail: string): Route {
  return () => {
    throw new HttpError(status, detail);
  };
}
const NOT_FOUND = reject(404, "Not Found");

function checkPhotoId(photoId: string): void {
  if (!PHOTO_ID_RE.test(photoId)) throw new HttpError(404, "Photo not found");
}

// pydantic's bool parsing for query params (FastAPI): anything else is a 422.
const TRUE_WORDS = new Set(["1", "on", "t", "true", "y", "yes"]);
const FALSE_WORDS = new Set(["0", "off", "f", "false", "n", "no"]);



/** GET /search. Like the Python endpoint, except that dates must be written
 *  YYYY-MM-DD and ints as plain digits (Python also took 20190701, week
 *  dates, "5.0" and "+5"; the web app never sends those). */
function searchRoute(url: URL, env: ApiEnv, makeEmbed: MakeEmbed): Route {
  const q = lastParam(url, "q");
  const hasQuery = !!(q && q.trim());
  if (hasQuery && !env.OPENAI_API_KEY) return reject(503, "search is not configured");

  const rawDocs = lastParam(url, "include_docs");
  let includeDocs = false;
  if (rawDocs !== null) {
    const v = rawDocs.toLowerCase();
    if (TRUE_WORDS.has(v)) includeDocs = true;
    else if (!FALSE_WORDS.has(v)) return reject(422, "include_docs must be a boolean");
  }
  const dateFrom = lastParam(url, "date_from") || null;
  const dateTo = lastParam(url, "date_to") || null;

  return (u, claims, e) => {
    const limit = intParam(u, "limit", 50, 1, 200);
    const offset = intParam(u, "offset", 0, 0);
    if (dateFrom && !isIsoDay(dateFrom)) throw new HttpError(400, "invalid date_from: expected YYYY-MM-DD");
    // 9999-12-31: the day after has no 4-digit year (Python 500'd here).
    if (dateTo && (!isIsoDay(dateTo) || dateTo === "9999-12-31")) {
      throw new HttpError(400, "invalid date_to: expected YYYY-MM-DD");
    }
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
    if (photoId === null) return NOT_FOUND;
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
    if (albumId === null) return NOT_FOUND;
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
    if (albumId === null) return NOT_FOUND;
    return () => async (db) => {
      const album = await getAlbum(db, albumId);
      if (!album) throw new HttpError(404, "Album not found");
      return json(album);
    };
  }
  m = PHOTO_INFO_RE.exec(path);
  if (m) {
    const photoId = decodeSegment(m[1]);
    if (photoId === null) return NOT_FOUND;
    return () => async (db, claims, env) => {
      const info = await photoInfo(db, photoId, isAdmin(claims, env));
      if (!info) throw new HttpError(404, "Photo not found");
      return json(info);
    };
  }
  m = PHOTO_RE.exec(path);
  if (m) {
    const photoId = decodeSegment(m[1]);
    if (photoId === null) return NOT_FOUND;
    const bucket = env.R2_THUMBS;
    if (!bucket) return reject(503, "photo storage is not configured");
    return () => {
      checkPhotoId(photoId);
      return async (db, claims, e, { request: req }) =>
        servePhoto(db, bucket, photoId, isAdmin(claims, e), req);
    };
  }
  return null;
}

/** Answer an API request, or null when the path is not an API endpoint or
 *  the method is wrong (index.ts answers 404). */
export async function handleApi(
  request: Request,
  env: ApiEnv,
  ctx: ExecutionContext,
  // Injected in tests; prod opens a Hyperdrive client per request.
  runDb: <T>(fn: (db: Db) => Promise<T>) => Promise<T> = (fn) => withDb(env, ctx, fn),
  makeEmbed: MakeEmbed = (key) => openAiEmbed(key, EMBED_MODEL),
): Promise<Response | null> {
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

  // Before route(): /search starts its OpenAI call there, which must not
  // happen when the database can't answer anyway.
  if (!dbConfigured(env)) return json({ detail: "database is not configured" }, 503);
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
        msg: "api request failed",
        path: url.pathname,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return json({ detail: "temporarily unavailable, try again" }, 503);
  }
}

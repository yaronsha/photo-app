// Originals and admin hide/unhide on the Worker. A port of the /photo/{id},
// /photo/{id}/hide and /photo/{id}/unhide handlers in app/api/main.py.
import type { Db } from "./db";
import { thumbCacheKey } from "./thumb";

export class PhotoError extends Error {
  constructor(public status: number, public detail: string) {
    super(detail);
  }
}

/** storage_path comes from our own indexer, but treat it as untrusted (a
 *  hand-edited row, a stale dump), like _check_key in Python: only clean
 *  keys under photos/. */
export function checkKey(key: string | null): void {
  if (!key) throw new PhotoError(404, "Photo not found");
  if (!key.startsWith("photos/")) throw new PhotoError(403, "Access denied");
  if (key.split("/").includes("..")) throw new PhotoError(403, "Access denied");
  if (key.includes("\\")) throw new PhotoError(403, "Access denied");
}

// Python stored these with datetime.now(timezone.utc).isoformat(), e.g.
// "2026-12-07T22:25:40.123456+00:00". Keep the same shape.
export function pythonUtcNow(now = new Date()): string {
  return now.toISOString().replace("Z", "000+00:00");
}

const CONTENT_TYPES: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  heic: "image/heic",
  heif: "image/heif",
  mp4: "video/mp4",
  mov: "video/quicktime",
};

/** Originals are served from the app's own origin, so never trust a stored
 *  type that a browser could run (text/html, image/svg+xml): only image/* and
 *  video/* from R2 metadata, else the extension map. */
export function contentTypeFor(key: string, stored?: string): string {
  const t = stored?.toLowerCase().split(";")[0].trim();
  if (t && /^(image|video)\/[a-z0-9.+-]+$/.test(t) && !t.startsWith("image/svg")) return t;
  const ext = key.split(".").pop()?.toLowerCase() ?? "";
  return CONTENT_TYPES[ext] ?? "application/octet-stream";
}

/** The inclusive byte span R2 actually returned for a range. R2Range is
 *  {offset, length?}, {offset?, length} or {suffix}, and a length past the
 *  end is cut short, so clamp to the object size. */
export function rangeBounds(range: R2Range, size: number): { start: number; end: number } {
  if ("suffix" in range && range.suffix !== undefined) {
    return { start: Math.max(0, size - range.suffix), end: size - 1 };
  }
  const start = "offset" in range && range.offset !== undefined ? range.offset : 0;
  const length = "length" in range && range.length !== undefined ? range.length : size - start;
  return { start, end: Math.min(size, start + length) - 1 };
}

/** GET /photo/{id}: the original bytes, streamed from R2. Python answered
 *  with a 302 to a 1-hour presigned URL; streaming through the R2 binding
 *  needs no S3 keys and keeps the bytes behind the sign-in. */
export async function servePhoto(
  db: Db,
  bucket: R2Bucket,
  photoId: string,
  admin: boolean,
  request: Request,
): Promise<Response> {
  const [row] = await db.query<{ storage_path: string | null; hidden_at: string | null }>(
    "SELECT storage_path, hidden_at FROM photos WHERE id = $1",
    [photoId],
  );
  // Hidden photos look like they don't exist to non-admins (_can_see).
  if (!row || (row.hidden_at !== null && !admin)) throw new PhotoError(404, "Photo not found");
  checkKey(row.storage_path);
  const key = row.storage_path as string;

  const obj = await bucket.get(key, { range: request.headers, onlyIf: request.headers });
  if (obj === null) throw new PhotoError(404, "Photo bytes not found");

  const headers = new Headers();
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Content-Type", contentTypeFor(key, obj.httpMetadata?.contentType));
  headers.set("ETag", obj.httpEtag);
  headers.set("Accept-Ranges", "bytes");
  // Never cache a hidden photo anywhere; otherwise only in this browser.
  headers.set("Cache-Control", row.hidden_at !== null ? "private, no-store" : "private, max-age=3600");
  headers.set("X-Api-Backend", "worker");

  // A failed precondition (If-None-Match matched) comes back with no body.
  if (!("body" in obj) || !obj.body) return new Response(null, { status: 304, headers });

  const range = (obj as R2ObjectBody & { range?: R2Range }).range;
  if (range && request.headers.has("Range")) {
    const { start, end } = rangeBounds(range, obj.size);
    headers.set("Content-Range", `bytes ${start}-${end}/${obj.size}`);
    headers.set("Content-Length", String(end - start + 1));
    return new Response(obj.body, { status: 206, headers });
  }
  headers.set("Content-Length", String(obj.size));
  return new Response(obj.body, { headers });
}

/** POST /photo/{id}/hide and /unhide (admin only, checked by the caller).
 *  Idempotent, one short UPDATE. Hiding also deletes the stored thumbnail
 *  and this location's edge-cache copy, because the /thumb fast path serves
 *  them with no database check. */
export async function setHidden(
  db: Db,
  bucket: R2Bucket | undefined,
  ctx: ExecutionContext,
  origin: string,
  photoId: string,
  hidden: boolean,
  email: string | null,
): Promise<{ id: string; hidden: boolean }> {
  const rows = hidden
    ? await db.query<{ hidden_at: string | null }>(
        `UPDATE photos
         SET hidden_at = COALESCE(hidden_at, $2),
             hidden_by = CASE WHEN hidden_at IS NULL THEN $3 ELSE hidden_by END
         WHERE id = $1
         RETURNING hidden_at`,
        [photoId, pythonUtcNow(), email],
      )
    : await db.query<{ hidden_at: string | null }>(
        `UPDATE photos SET hidden_at = NULL, hidden_by = NULL
         WHERE id = $1 RETURNING hidden_at`,
        [photoId],
      );
  if (rows.length === 0) throw new PhotoError(404, "Photo not found");

  if (hidden) {
    // Best-effort, like _drop_stored_thumb: the hide itself is committed.
    if (bucket) {
      try {
        await bucket.delete(`thumbs/${photoId}.jpg`);
      } catch (err) {
        console.error(
          JSON.stringify({
            msg: "hide: failed to delete stored thumb",
            photo_id: photoId,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }
    }
    ctx.waitUntil(caches.default.delete(thumbCacheKey(origin, photoId)));
  }
  console.log(JSON.stringify({ msg: "photo hide toggled", photo_id: photoId, hidden, by: email }));
  return { id: photoId, hidden: rows[0].hidden_at !== null };
}

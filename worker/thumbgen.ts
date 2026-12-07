// Make a missing thumbnail on the Worker. A port of the R2-miss half of the
// /thumb/{id} handler in app/api/main.py: same visibility rules, same size
// (fit inside 400x400, never upscaled) and JPEG quality 85 as _make_thumb in
// app/indexer/thumb.py. Cloudflare's Images binding does the decode, so
// HEIC originals work and EXIF orientation is applied.
import type { Db } from "./db";
import { checkKey, PhotoError } from "./photos";
import { thumbCacheKey } from "./thumb";

export const THUMB_SIZE = 400;
export const THUMB_QUALITY = 85;
// The Images binding refuses inputs over 20 MB.
export const MAX_INPUT_BYTES = 20 * 1024 * 1024;

/** The original is too big for the Images binding: the caller falls back. */
export class TooBigForImages extends Error {}

export async function generateThumb(
  db: Db,
  bucket: R2Bucket,
  images: ImagesBinding,
  ctx: ExecutionContext,
  origin: string,
  photoId: string,
  admin: boolean,
): Promise<Response> {
  const [row] = await db.query<{ storage_path: string | null; hidden_at: string | null }>(
    "SELECT storage_path, hidden_at FROM photos WHERE id = $1",
    [photoId],
  );
  // Hidden photos look like they don't exist to non-admins (_can_see).
  if (!row || (row.hidden_at !== null && !admin)) throw new PhotoError(404, "Photo not found");
  checkKey(row.storage_path);

  const src = await bucket.get(row.storage_path as string);
  if (src === null) throw new PhotoError(404, "Photo bytes not found");
  if (src.size > MAX_INPUT_BYTES) {
    await src.body.cancel();
    throw new TooBigForImages(`original is ${src.size} bytes`);
  }

  const result = await images
    .input(src.body)
    .transform({ width: THUMB_SIZE, height: THUMB_SIZE, fit: "scale-down" })
    .output({ format: "image/jpeg", quality: THUMB_QUALITY });
  const bytes = await result.response().arrayBuffer();

  if (row.hidden_at !== null) {
    // An admin viewing a hidden photo: never store or cache its thumb, since
    // the /thumb fast path serves thumbs/ to anyone signed in.
    return new Response(bytes, {
      headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, no-store" },
    });
  }

  const thumbKey = `thumbs/${photoId}.jpg`;
  const stored = await bucket.put(thumbKey, bytes, { httpMetadata: { contentType: "image/jpeg" } });
  console.log(JSON.stringify({ msg: "thumb generated", photo_id: photoId, bytes: bytes.byteLength }));
  // Same headers as the fast path in thumb.ts: the id is a content hash.
  const response = new Response(bytes, {
    headers: {
      "Content-Type": "image/jpeg",
      "Cache-Control": "public, max-age=31536000, immutable",
      ETag: stored.httpEtag,
    },
  });
  ctx.waitUntil(caches.default.put(thumbCacheKey(origin, photoId), response.clone()));
  return response;
}

export interface ThumbGenEnv {
  HYPERDRIVE?: { connectionString: string };
  IMAGES?: ImagesBinding;
  R2_THUMBS: R2Bucket;
}

/** What /thumb does on an R2 miss: make the thumb here when the Worker has
 *  the database and the Images binding, else null (the container makes it).
 *  Anything unexpected (the Images binding can't read the file, a database
 *  error, an original over 20 MB) is logged and also returns null. */
export async function thumbOnMiss(
  env: ThumbGenEnv,
  ctx: ExecutionContext,
  origin: string,
  photoId: string,
  admin: boolean,
  runDb: <T>(fn: (db: Db) => Promise<T>) => Promise<T>,
): Promise<Response | null> {
  if (!env.HYPERDRIVE || !env.IMAGES) return null;
  const images = env.IMAGES;
  try {
    return await runDb((db) => generateThumb(db, env.R2_THUMBS, images, ctx, origin, photoId, admin));
  } catch (err) {
    if (err instanceof PhotoError) {
      return Response.json({ detail: err.detail }, { status: err.status });
    }
    console.error(
      JSON.stringify({
        msg: "worker thumb generation failed, falling back to container",
        photo_id: photoId,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return null;
  }
}

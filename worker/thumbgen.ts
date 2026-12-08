// Make a missing thumbnail. A port of the R2-miss half of the /thumb/{id}
// handler in app/api/main.py: same visibility rules, same size
// (fit inside 400x400, never upscaled) and JPEG quality 85 as _make_thumb in
// app/indexer/thumb.py. Cloudflare's Images binding does the decode, so
// HEIC originals work and EXIF orientation is applied.
import { dbConfigured, type Db } from "./db";
import { checkKey, contentTypeFor, PhotoError } from "./photos";

export const THUMB_SIZE = 400;
export const THUMB_QUALITY = 85;
// The Images binding refuses inputs over 20 MB.
export const MAX_INPUT_BYTES = 20 * 1024 * 1024;

/** This file can never get a thumb here (not an image, or over the Images
 *  binding's 20 MB input limit): answered 404, not a retryable 503. */
export class CantMakeThumb extends Error {}

const WORKER = { "X-Api-Backend": "worker" };

type HiddenRow = { storage_path: string | null; hidden_at: string | null };

export async function generateThumb(
  db: Db,
  bucket: R2Bucket,
  images: ImagesBinding,
  photoId: string,
  admin: boolean,
): Promise<Response> {
  const [row] = await db.query<HiddenRow>(
    "SELECT storage_path, hidden_at FROM photos WHERE id = $1",
    [photoId],
  );
  // Hidden photos look like they don't exist to non-admins (_can_see).
  if (!row || (row.hidden_at !== null && !admin)) throw new PhotoError(404, "Photo not found");
  checkKey(row.storage_path);
  // Videos and other non-images: Images can't read them (nor could Pillow).
  if (!contentTypeFor(row.storage_path as string).startsWith("image/")) {
    throw new CantMakeThumb(`not an image: ${row.storage_path}`);
  }

  // Size first (a HEAD, no bytes), so an original Images can't take is
  // never downloaded.
  const head = await bucket.head(row.storage_path as string);
  if (head === null) throw new PhotoError(404, "Photo bytes not found");
  if (head.size > MAX_INPUT_BYTES) throw new CantMakeThumb(`original is ${head.size} bytes`);
  const src = await bucket.get(row.storage_path as string);
  if (src === null) throw new PhotoError(404, "Photo bytes not found");

  const result = await images
    .input(src.body)
    .transform({ width: THUMB_SIZE, height: THUMB_SIZE, fit: "scale-down" })
    .output({ format: "image/jpeg", quality: THUMB_QUALITY });
  const bytes = await result.response().arrayBuffer();

  if (row.hidden_at !== null) {
    // An admin viewing a hidden photo: never store or cache its thumb, since
    // the /thumb fast path serves thumbs/ to anyone signed in.
    return new Response(bytes, {
      headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, no-store", ...WORKER },
    });
  }

  const thumbKey = `thumbs/${photoId}.jpg`;
  const stored = await bucket.put(thumbKey, bytes, { httpMetadata: { contentType: "image/jpeg" } });
  // A hide may have landed while we were resizing: it deleted thumbs/{id}.jpg
  // before we wrote it. Look again, and undo the write if so (like the
  // re-check in app/indexer/thumb.py). The edge cache is left to the fast
  // path's next R2 read, so there's nothing to purge here.
  const [now] = await db.query<HiddenRow>("SELECT storage_path, hidden_at FROM photos WHERE id = $1", [
    photoId,
  ]);
  if (!now || now.hidden_at !== null) {
    await bucket.delete(thumbKey);
    console.log(JSON.stringify({ msg: "thumb dropped: hidden while generating", photo_id: photoId }));
    if (!now || !admin) throw new PhotoError(404, "Photo not found");
    return new Response(bytes, {
      headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, no-store", ...WORKER },
    });
  }
  console.log(JSON.stringify({ msg: "thumb generated", photo_id: photoId, bytes: bytes.byteLength }));
  // Same headers as the fast path in thumb.ts: the id is a content hash.
  return new Response(bytes, {
    headers: {
      "Content-Type": "image/jpeg",
      "Cache-Control": "public, max-age=31536000, immutable",
      ETag: stored.httpEtag,
      ...WORKER,
    },
  });
}

export interface ThumbGenEnv {
  HYPERDRIVE?: { connectionString: string };
  IMAGES?: ImagesBinding;
  R2_THUMBS: R2Bucket;
}

/** What /thumb does on an R2 miss: make the thumb; 404 for an unknown or
 *  hidden photo (non-admin), missing bytes, a non-image or an original over
 *  20 MB; null (the caller answers 503) when there is no database or Images
 *  binding, and, logged, when Images can't read the file or the database
 *  errors. Without the bindings visibility isn't checked, so a hidden photo
 *  then gets that 503 too (it reveals nothing). */
export async function thumbOnMiss(
  env: ThumbGenEnv,
  photoId: string,
  admin: boolean,
  runDb: <T>(fn: (db: Db) => Promise<T>) => Promise<T>,
): Promise<Response | null> {
  if (!dbConfigured(env) || !env.IMAGES) return null;
  const images = env.IMAGES;
  try {
    return await runDb((db) => generateThumb(db, env.R2_THUMBS, images, photoId, admin));
  } catch (err) {
    if (err instanceof PhotoError) {
      return Response.json({ detail: err.detail }, { status: err.status, headers: WORKER });
    }
    if (err instanceof CantMakeThumb) {
      return Response.json(
        { detail: "No thumbnail for this file" },
        { status: 404, headers: { ...WORKER, "Cache-Control": "no-store" } },
      );
    }
    console.error(
      JSON.stringify({
        msg: "thumb generation failed",
        photo_id: photoId,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return null;
  }
}

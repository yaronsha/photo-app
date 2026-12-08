// Serve /thumb/{id} from R2 + edge cache in the Worker isolate.
//
// Flow: auth → caches.default.match → R2_THUMBS.get → make it on a miss
// (thumbgen.ts), or 503 when it can't be made
// Auth runs before any cache read so cached bytes can't leak unauthenticated.
import { verifyAuth, type AuthEnv } from "./auth";

export interface ThumbEnv extends AuthEnv {
  R2_THUMBS: R2Bucket;
}

// Photo ids are 16 lowercase hex chars (sha256 prefix). Validate before keying R2.
const ID_RE = /^[0-9a-f]{16}$/;

// Strip query string from cache key: /thumb/{id}?anything would otherwise
// cache as a separate 1-year-immutable entry for identical R2 bytes.
export function thumbCacheKey(origin: string, id: string): Request {
  return new Request(`${origin}/thumb/${id}`);
}

export async function handleThumb(
  request: Request,
  env: ThumbEnv,
  ctx: ExecutionContext,
  // Makes a missing thumb (thumbgen.ts); null = it can't.
  onMiss?: (id: string, claims: Record<string, unknown>) => Promise<Response | null>,
): Promise<Response> {
  const auth = await verifyAuth(request, env);
  if (!auth.ok) {
    return new Response(auth.detail, { status: auth.status });
  }

  const parsed = new URL(request.url);
  const id = parsed.pathname.slice("/thumb/".length);
  if (!ID_RE.test(id)) {
    return new Response("bad thumbnail id", { status: 400 });
  }

  const cacheKey = thumbCacheKey(parsed.origin, id);
  const cache = caches.default;
  const cached = await cache.match(cacheKey);
  if (cached) return cached;

  const obj = await env.R2_THUMBS.get(`thumbs/${id}.jpg`);
  if (obj === null) {
    // Not in R2 yet: make it now.
    const made = onMiss ? await onMiss(id, auth.claims) : null;
    return (
      made ??
      Response.json(
        { detail: "Thumbnail unavailable" },
        { status: 503, headers: { "X-Api-Backend": "worker", "Cache-Control": "no-store" } },
      )
    );
  }

  const response = new Response(obj.body, {
    headers: {
      "Content-Type": "image/jpeg",
      // id is a content hash → same id always maps to same bytes → immutable is safe.
      "Cache-Control": "public, max-age=31536000, immutable",
      ETag: obj.httpEtag,
    },
  });
  ctx.waitUntil(cache.put(cacheKey, response.clone()));
  return response;
}

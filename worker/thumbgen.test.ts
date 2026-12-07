import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "./db";
import { MAX_INPUT_BYTES, thumbOnMiss } from "./thumbgen";

const ID = "0011223344556677";
const ORIGIN = "https://app.example";

function makeCtx() {
  return { waitUntil: vi.fn() } as unknown as ExecutionContext & { waitUntil: ReturnType<typeof vi.fn> };
}

function makeBucket(objects: Record<string, { size?: number }>) {
  return {
    get: vi.fn(async (key: string) => {
      const o = objects[key];
      if (!o) return null;
      return { size: o.size ?? 10, body: { cancel: vi.fn(async () => undefined) } };
    }),
    put: vi.fn(async () => ({ httpEtag: '"thumb-etag"' })),
  };
}

// Records the transform and output it was asked for; returns fixed JPEG bytes.
function makeImages(fail?: Error) {
  const seen: { transform?: unknown; output?: unknown } = {};
  const images = {
    input: vi.fn(() => ({
      transform(t: unknown) {
        seen.transform = t;
        return this;
      },
      async output(o: unknown) {
        seen.output = o;
        if (fail) throw fail;
        return { response: () => new Response("JPEG") };
      },
    })),
  };
  return { images, seen };
}

function runDbFor(rows: unknown[]) {
  const db: Db = { query: async <T>() => rows as T[] };
  return <T>(fn: (db: Db) => Promise<T>) => fn(db);
}

let cachePut: ReturnType<typeof vi.fn>;
beforeEach(() => {
  cachePut = vi.fn(async () => undefined);
  vi.stubGlobal("caches", { default: { put: cachePut } });
});

const env = (bucket: unknown, images: unknown) => ({
  HYPERDRIVE: { connectionString: "x" },
  IMAGES: images as ImagesBinding,
  R2_THUMBS: bucket as R2Bucket,
});

describe("thumbOnMiss", () => {
  it("makes a 400px JPEG at quality 85, stores it and edge-caches it", async () => {
    const bucket = makeBucket({ "photos/a.heic": {} });
    const { images, seen } = makeImages();
    const ctx = makeCtx();
    const res = await thumbOnMiss(
      env(bucket, images), ctx, ORIGIN, ID, false,
      runDbFor([{ storage_path: "photos/a.heic", hidden_at: null }]),
    );
    expect(res!.status).toBe(200);
    expect(await res!.text()).toBe("JPEG");
    expect(res!.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
    expect(res!.headers.get("ETag")).toBe('"thumb-etag"');
    expect(seen.transform).toEqual({ width: 400, height: 400, fit: "scale-down" });
    expect(seen.output).toEqual({ format: "image/jpeg", quality: 85 });
    expect(bucket.put).toHaveBeenCalledWith(`thumbs/${ID}.jpg`, expect.anything(), {
      httpMetadata: { contentType: "image/jpeg" },
    });
    expect(cachePut).toHaveBeenCalledOnce();
    expect((cachePut.mock.calls[0][0] as Request).url).toBe(`${ORIGIN}/thumb/${ID}`);
  });

  it("404s a hidden photo for a non-admin, and never stores one for an admin", async () => {
    const bucket = makeBucket({ "photos/a.jpg": {} });
    const { images } = makeImages();
    const rows = [{ storage_path: "photos/a.jpg", hidden_at: "2026-12-01T00:00:00+00:00" }];
    let res = await thumbOnMiss(env(bucket, images), makeCtx(), ORIGIN, ID, false, runDbFor(rows));
    expect(res!.status).toBe(404);
    expect(await res!.json()).toEqual({ detail: "Photo not found" });
    expect(bucket.get).not.toHaveBeenCalled();

    res = await thumbOnMiss(env(bucket, images), makeCtx(), ORIGIN, ID, true, runDbFor(rows));
    expect(res!.status).toBe(200);
    expect(res!.headers.get("Cache-Control")).toBe("private, no-store");
    expect(bucket.put).not.toHaveBeenCalled();
    expect(cachePut).not.toHaveBeenCalled();
  });

  it("answers 404 for an unknown photo or missing bytes, 403 for a bad key", async () => {
    const { images } = makeImages();
    let res = await thumbOnMiss(env(makeBucket({}), images), makeCtx(), ORIGIN, ID, true, runDbFor([]));
    expect(res!.status).toBe(404);
    res = await thumbOnMiss(
      env(makeBucket({}), images), makeCtx(), ORIGIN, ID, true,
      runDbFor([{ storage_path: "photos/gone.jpg", hidden_at: null }]),
    );
    expect(await res!.json()).toEqual({ detail: "Photo bytes not found" });
    res = await thumbOnMiss(
      env(makeBucket({}), images), makeCtx(), ORIGIN, ID, true,
      runDbFor([{ storage_path: "thumbs/x.jpg", hidden_at: null }]),
    );
    expect(res!.status).toBe(403);
  });

  it("leaves it to the container when Images fails, the original is too big, or a binding is missing", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const rows = [{ storage_path: "photos/a.mov", hidden_at: null }];
    const failing = makeImages(new Error("unsupported format")).images;
    expect(
      await thumbOnMiss(env(makeBucket({ "photos/a.mov": {} }), failing), makeCtx(), ORIGIN, ID, true, runDbFor(rows)),
    ).toBeNull();

    const big = makeBucket({ "photos/a.mov": { size: MAX_INPUT_BYTES + 1 } });
    const { images } = makeImages();
    expect(await thumbOnMiss(env(big, images), makeCtx(), ORIGIN, ID, true, runDbFor(rows))).toBeNull();
    expect(images.input).not.toHaveBeenCalled();

    const noImages = { HYPERDRIVE: { connectionString: "x" }, R2_THUMBS: big as unknown as R2Bucket };
    expect(await thumbOnMiss(noImages, makeCtx(), ORIGIN, ID, true, runDbFor(rows))).toBeNull();
    err.mockRestore();
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "./db";
import { MAX_INPUT_BYTES, thumbOnMiss } from "./thumbgen";

const ID = "0011223344556677";
const ORIGIN = "https://app.example";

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

// Each query returns the next entry of `answers` (the last one repeats).
function runDbFor(...answers: unknown[][]) {
  let i = 0;
  const db: Db = { query: async <T>() => answers[Math.min(i++, answers.length - 1)] as T[] };
  return <T>(fn: (db: Db) => Promise<T>) => fn(db);
}

const REQ = new Request(`${ORIGIN}/thumb/${ID}`);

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
  it("makes a 400px JPEG at quality 85, stores it, leaves edge caching to the fast path", async () => {
    const bucket = makeBucket({ "photos/a.heic": {} });
    const { images, seen } = makeImages();
    const res = await thumbOnMiss(
      env(bucket, images), REQ, ID, false,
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
    expect(res!.headers.get("X-Api-Backend")).toBe("worker");
    // The fast path caches it on the next R2 read; the generator never does.
    expect(cachePut).not.toHaveBeenCalled();
  });

  it("404s a hidden photo for a non-admin, and never stores one for an admin", async () => {
    const bucket = makeBucket({ "photos/a.jpg": {} });
    const { images } = makeImages();
    const rows = [{ storage_path: "photos/a.jpg", hidden_at: "2026-12-01T00:00:00+00:00" }];
    let res = await thumbOnMiss(env(bucket, images), REQ, ID, false, runDbFor(rows));
    expect(res!.status).toBe(404);
    expect(await res!.json()).toEqual({ detail: "Photo not found" });
    expect(res!.headers.get("X-Api-Backend")).toBe("worker");
    expect(bucket.get).not.toHaveBeenCalled();

    res = await thumbOnMiss(env(bucket, images), REQ, ID, true, runDbFor(rows));
    expect(res!.status).toBe(200);
    expect(res!.headers.get("Cache-Control")).toBe("private, no-store");
    expect(bucket.put).not.toHaveBeenCalled();
    expect(cachePut).not.toHaveBeenCalled();
  });

  it("answers 404 for an unknown photo or missing bytes, 403 for a bad key", async () => {
    const { images } = makeImages();
    let res = await thumbOnMiss(env(makeBucket({}), images), REQ, ID, true, runDbFor([]));
    expect(res!.status).toBe(404);
    res = await thumbOnMiss(
      env(makeBucket({}), images), REQ, ID, true,
      runDbFor([{ storage_path: "photos/gone.jpg", hidden_at: null }]),
    );
    expect(await res!.json()).toEqual({ detail: "Photo bytes not found" });
    res = await thumbOnMiss(
      env(makeBucket({}), images), REQ, ID, true,
      runDbFor([{ storage_path: "thumbs/x.jpg", hidden_at: null }]),
    );
    expect(res!.status).toBe(403);
  });

  it("drops the stored thumb when a hide lands while it is being made", async () => {
    const bucket = { ...makeBucket({ "photos/a.jpg": {} }), delete: vi.fn(async () => undefined) };
    const { images } = makeImages();
    const visible = [{ storage_path: "photos/a.jpg", hidden_at: null }];
    const hidden = [{ storage_path: "photos/a.jpg", hidden_at: "2026-12-08T00:00:00+00:00" }];
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    let res = await thumbOnMiss(env(bucket, images), REQ, ID, false, runDbFor(visible, hidden));
    expect(res!.status).toBe(404);
    expect(bucket.delete).toHaveBeenCalledWith(`thumbs/${ID}.jpg`);
    res = await thumbOnMiss(env(bucket, images), REQ, ID, true, runDbFor(visible, hidden));
    expect(res!.status).toBe(200);
    expect(res!.headers.get("Cache-Control")).toBe("private, no-store");
    expect(bucket.delete).toHaveBeenCalledTimes(2);
    expect(cachePut).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it("skips non-images and the container escape hatch without touching Images", async () => {
    const bucket = makeBucket({ "photos/a.mov": {}, "photos/a.jpg": {} });
    const { images } = makeImages();
    expect(
      await thumbOnMiss(env(bucket, images), REQ, ID, true, runDbFor([{ storage_path: "photos/a.mov", hidden_at: null }])),
    ).toBeNull();
    const forced = new Request(REQ.url, { headers: { "X-Api-Backend": "container" } });
    expect(
      await thumbOnMiss(env(bucket, images), forced, ID, true, runDbFor([{ storage_path: "photos/a.jpg", hidden_at: null }])),
    ).toBeNull();
    expect(images.input).not.toHaveBeenCalled();
    expect(bucket.get).not.toHaveBeenCalled();
  });

  it("leaves it to the container when Images fails, the original is too big, or a binding is missing", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const rows = [{ storage_path: "photos/a.mov", hidden_at: null }];
    const failing = makeImages(new Error("unsupported format")).images;
    expect(
      await thumbOnMiss(env(makeBucket({ "photos/a.mov": {} }), failing), REQ, ID, true, runDbFor(rows)),
    ).toBeNull();

    const big = makeBucket({ "photos/a.mov": { size: MAX_INPUT_BYTES + 1 } });
    const { images } = makeImages();
    expect(await thumbOnMiss(env(big, images), REQ, ID, true, runDbFor(rows))).toBeNull();
    expect(images.input).not.toHaveBeenCalled();

    const noImages = { HYPERDRIVE: { connectionString: "x" }, R2_THUMBS: big as unknown as R2Bucket };
    expect(await thumbOnMiss(noImages, REQ, ID, true, runDbFor(rows))).toBeNull();
    err.mockRestore();
  });
});

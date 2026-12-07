// GET /search on the Worker. A straight port of search() in
// app/search/query.py: the same browse and vector paths, the same SQL
// filters, overfetch sizes, year pre-filter and album-scoped exact ranking,
// so results and scores match the Python endpoint.
import type { Db } from "./db";
import { attachPeople, RESULT_COLUMNS, resultJson, type PhotoRow } from "./queries";

export type HiddenMode = "exclude" | "only";
export type PeopleMode = "any" | "all";

export interface SearchParams {
  q: string | null;
  limit: number;
  offset: number;
  /** Validated YYYY-MM-DD, or null. */
  dateFrom: string | null;
  dateTo: string | null;
  personIds: string[];
  peopleMode: PeopleMode;
  includeDocs: boolean;
  hidden: HiddenMode;
  albumId: string | null;
}

/** Text → query vector. Prod calls OpenAI; tests pass a fake. */
export type Embed = (text: string) => Promise<number[]>;

type SearchResponse = { results: ReturnType<typeof resultJson>[]; has_more: boolean };

/** The day after a YYYY-MM-DD date, like (date + timedelta(days=1)).isoformat(). */
export function nextDay(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/** Builds the WHERE clauses shared by both paths, numbering params as it goes. */
class Where {
  clauses: string[] = [];
  constructor(public params: unknown[]) {}
  add(sql: string, ...values: unknown[]) {
    let out = sql;
    for (const v of values) {
      this.params.push(v);
      out = out.replace("?", `$${this.params.length}`);
    }
    this.clauses.push(out);
  }
  get sql() {
    return this.clauses.length ? `WHERE ${this.clauses.join(" AND ")}` : "";
  }
}

function addFilters(
  w: Where,
  p: SearchParams,
  lo: string | null,
  hi: string | null,
  opts: { requireDate: boolean; photosOnly: boolean },
) {
  w.add(p.hidden === "only" ? "p.hidden_at IS NOT NULL" : "p.hidden_at IS NULL");
  if (opts.requireDate) w.add("p.taken_at IS NOT NULL");
  if (opts.photosOnly) w.add("(p.content_type = 'photo' OR p.content_type IS NULL)");
  if (lo !== null) w.add("p.taken_at >= ?", lo);
  if (hi !== null) w.add("p.taken_at < ?", hi);
  if (p.personIds.length) {
    if (p.peopleMode === "all") {
      // len(person_ids) in Python counts repeats too, so do the same.
      w.add(
        `p.id IN (SELECT photo_id FROM photo_people WHERE person_id = ANY(?::text[])
                  GROUP BY photo_id HAVING count(DISTINCT person_id) = ?)`,
        p.personIds,
        p.personIds.length,
      );
    } else {
      w.add("p.id IN (SELECT photo_id FROM photo_people WHERE person_id = ANY(?::text[]))", p.personIds);
    }
  }
  if (p.albumId) w.add("p.id IN (SELECT photo_id FROM photo_albums WHERE album_id = ?)", p.albumId);
}

export async function search(db: Db, p: SearchParams, embed: Embed): Promise<SearchResponse> {
  const lo = p.dateFrom;
  const hi = p.dateTo ? nextDay(p.dateTo) : null;
  const hasDate = lo !== null || hi !== null;
  const hasQuery = !!(p.q && p.q.trim());
  const hiddenOnly = p.hidden === "only";
  if (!hasQuery && !hasDate && !p.personIds.length && !hiddenOnly && !p.albumId) {
    return { results: [], has_more: false };
  }
  return hasQuery ? vectorSearch(db, p, lo, hi, embed) : browse(db, p, lo, hi);
}

async function browse(db: Db, p: SearchParams, lo: string | null, hi: string | null): Promise<SearchResponse> {
  // A hidden-only view or an album is a whole set: keep undated photos and documents.
  const wholeSet = p.hidden === "only" || !!p.albumId;
  const w = new Where([]);
  addFilters(w, p, lo, hi, { requireDate: !wholeSet, photosOnly: !p.includeDocs && !wholeSet });
  w.params.push(p.limit + 1, p.offset);
  const n = w.params.length;
  // limit+1 to detect has_more without a COUNT.
  const rows = await db.query<PhotoRow>(
    `SELECT ${RESULT_COLUMNS} FROM photos p ${w.sql}
     ORDER BY p.taken_at DESC NULLS LAST LIMIT $${n - 1} OFFSET $${n}`,
    w.params,
  );
  const page = rows.slice(0, p.limit);
  const people = await attachPeople(db, page.map((r) => r.id));
  return {
    results: page.map((r) => resultJson(r, people.get(r.id) ?? [], 0.0)),
    has_more: rows.length > p.limit,
  };
}

/** pgvector's text input, '[0.1,0.2,...]'. String(number) is the shortest
 *  round-trip form, like Python's str(float), so both send the same text. */
export function vectorLiteral(v: number[]): string {
  return `[${v.join(",")}]`;
}

async function vectorSearch(
  db: Db,
  p: SearchParams,
  lo: string | null,
  hi: string | null,
  embed: Embed,
): Promise<SearchResponse> {
  let albumIds: string[] | null = null;
  if (p.albumId) {
    const rows = await db.query<{ photo_id: string }>(
      "SELECT photo_id FROM photo_albums WHERE album_id = $1",
      [p.albumId],
    );
    albumIds = rows.map((r) => r.photo_id);
    if (albumIds.length === 0) return { results: [], has_more: false };
  }

  const qvec = vectorLiteral(await embed(p.q as string));

  // The hidden filter is always on and rarely shrinks a page, so it doesn't
  // count; "only" is very selective, so it does.
  const hasFilter =
    lo !== null || hi !== null || p.personIds.length > 0 || !p.includeDocs || p.hidden === "only";
  let n: number;
  if (albumIds !== null) {
    // Candidates are already the album, so no 200 cap.
    n = Math.min((p.limit + p.offset) * 4, albumIds.length);
  } else {
    const overfetch = hasFilter
      ? Math.min((p.limit + p.offset) * 4, 200)
      : Math.min(p.limit + p.offset, 200);
    const [{ count }] = await db.query<{ count: string }>("SELECT count(*) AS count FROM embeddings");
    n = Math.min(overfetch, Number(count) || 1);
  }

  let yearFilter: number | null = null;
  if (lo !== null && hi !== null && lo.slice(0, 4) === hi.slice(0, 4)) yearFilter = Number(lo.slice(0, 4));

  let pairs: { photo_id: string; dist: number }[];
  if (albumIds !== null) {
    // Exact ranking inside the album: the MATERIALIZED CTE keeps the planner
    // off the HNSW index, whose top-ef_search scan would drop most of a big
    // album (see _query_within in app/vectordb/pgvector_backend.py).
    const params: unknown[] = [qvec, albumIds];
    let year = "";
    if (yearFilter !== null) {
      params.push(yearFilter);
      year = ` AND year = $${params.length}`;
    }
    params.push(n);
    pairs = await db.query(
      `WITH candidates AS MATERIALIZED (
         SELECT photo_id, embedding <=> $1::vector AS dist
         FROM embeddings WHERE photo_id = ANY($2::text[])${year}
       )
       SELECT photo_id, dist FROM candidates ORDER BY dist LIMIT $${params.length}`,
      params,
    );
  } else {
    const params: unknown[] = [qvec];
    let year = "";
    if (yearFilter !== null) {
      params.push(yearFilter);
      year = ` WHERE year = $${params.length}`;
    }
    params.push(n);
    pairs = await db.query(
      `SELECT photo_id, embedding <=> $1::vector AS dist
       FROM embeddings${year} ORDER BY dist LIMIT $${params.length}`,
      params,
    );
  }
  if (pairs.length === 0) return { results: [], has_more: false };

  const w = new Where([]);
  w.add("p.id = ANY(?::text[])", pairs.map((r) => r.photo_id));
  addFilters(w, p, lo, hi, {
    requireDate: false,
    photosOnly: !p.includeDocs && p.hidden !== "only" && !p.albumId,
  });
  const rows = await db.query<PhotoRow>(`SELECT ${RESULT_COLUMNS} FROM photos p ${w.sql}`, w.params);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const people = await attachPeople(db, [...byId.keys()]);

  // Keep the vector rank order; score = 1 - cosine distance.
  const all = pairs
    .filter((r) => byId.has(r.photo_id))
    .map((r) => resultJson(byId.get(r.photo_id)!, people.get(r.photo_id) ?? [], 1.0 - Number(r.dist)));
  return {
    results: all.slice(p.offset, p.offset + p.limit),
    has_more: all.length > p.offset + p.limit,
  };
}

const EMBED_MODEL = "text-embedding-3-small"; // app/config.py embed_model
const EMBED_TIMEOUT_MS = 10_000;

/** The query embedding from OpenAI, decoded from base64 float32 like the
 *  Python SDK does by default, so both sides send pgvector the same numbers. */
export function openAiEmbed(apiKey: string, model = EMBED_MODEL): Embed {
  return async (text) => {
    const res = await fetch("https://api.openai.com/v1/embeddings", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model, input: text, encoding_format: "base64" }),
      signal: AbortSignal.timeout(EMBED_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`openai embeddings: HTTP ${res.status}`);
    const body = (await res.json()) as { data: { embedding: string }[] };
    return decodeFloat32(body.data[0].embedding);
  };
}

export function decodeFloat32(b64: string): number[] {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  // Little-endian, like numpy/array.array on every platform we run on.
  const view = new DataView(bytes.buffer);
  const out: number[] = new Array(bytes.length / 4);
  for (let i = 0; i < out.length; i++) out[i] = view.getFloat32(i * 4, true);
  return out;
}

// Read-only queries behind the album, people and photo-details endpoints.
// A straight port of app/search/albums.py and the /photo/{id}/info handler in
// app/api/main.py: same SQL shape, same ordering, same response fields.
// Only photos that are not admin-hidden count toward an album.
import type { Db } from "./db";

export type AlbumKind = "own" | "google" | "people";

// Titles Google Photos gives the albums it makes by itself ("Spotlight on
// Noa", "Trip to Vietnam", "eti & Avi"). Mirrors _GOOGLE_TITLE in Python.
// Python's \b is Unicode-aware and JS's (even with /u) is ASCII-only, so the
// word boundaries are spelled out with Unicode classes: a title like
// "Trip toאילת" must not match here when it doesn't match in Python.
// Python's \w is "str.isalnum() or _", which leaves out combining marks
// (Hebrew niqqud, accents), so \p{M} is deliberately not in the class.
// Also like Python: \d is any Unicode digit (\p{Nd}), and $ also matches
// before one trailing newline.
const WORD = String.raw`[\p{L}\p{N}_]`;
const GOOGLE_TITLE = new RegExp(
  String.raw`^(spotlight on|trip to|weekend in)(?!${WORD})|^\S+ & \S+\n?$`,
  "iu",
);
const YEAR = new RegExp(String.raw`(?<!${WORD})(18|19|20)\p{Nd}{2}(?!${WORD})`, "u");
const PEOPLE_SPAN_YEARS = 3;
export const COVER_COUNT = 3;
export const TOP_PEOPLE = 8;

export function albumKind(title: string, start: string | null, end: string | null): AlbumKind {
  if (GOOGLE_TITLE.test(title)) return "google";
  if (
    start && end && !YEAR.test(title) &&
    Number(end.slice(0, 4)) - Number(start.slice(0, 4)) > PEOPLE_SPAN_YEARS
  ) {
    return "people";
  }
  return "own";
}

interface AlbumRow {
  id: string;
  title: string;
  album_date: string | null;
  access: string | null;
  source: string;
  photo_count: string | number;
  start: string | null;
  end: string | null;
}

function albumDict(row: AlbumRow) {
  return {
    id: row.id,
    title: row.title,
    photo_count: Number(row.photo_count),
    start: row.start,
    end: row.end,
    album_date: row.album_date,
    access: row.access,
    source: row.source,
    kind: albumKind(row.title, row.start, row.end),
  };
}

/** Albums with at least one visible photo, newest (last photo) first. */
export async function listAlbums(db: Db) {
  const rows = await db.query<AlbumRow>(
    `WITH stats AS (
       SELECT pa.album_id, count(p.id) AS photo_count,
              min(p.taken_at) AS start, max(p.taken_at) AS "end"
       FROM photo_albums pa JOIN photos p ON p.id = pa.photo_id
       WHERE p.hidden_at IS NULL
       GROUP BY pa.album_id
     )
     SELECT a.id, a.title, a.album_date, a.access, a.source,
            s.photo_count, s.start, s."end"
     FROM albums a JOIN stats s ON s.album_id = a.id
     WHERE s.photo_count > 0
     ORDER BY s."end" DESC NULLS LAST, a.title`,
  );
  if (rows.length === 0) return [];

  // Cover photos: the first few photos of each album by taken date.
  const coverRows = await db.query<{ album_id: string; photo_id: string }>(
    `SELECT album_id, photo_id FROM (
       SELECT pa.album_id, p.id AS photo_id,
              row_number() OVER (
                PARTITION BY pa.album_id
                ORDER BY p.taken_at ASC NULLS LAST, p.id
              ) AS rn
       FROM photo_albums pa JOIN photos p ON p.id = pa.photo_id
       WHERE p.hidden_at IS NULL
     ) ranked
     WHERE rn <= $1
     ORDER BY album_id, rn`,
    [COVER_COUNT],
  );
  const covers = new Map<string, string[]>();
  for (const r of coverRows) {
    const list = covers.get(r.album_id) ?? [];
    list.push(r.photo_id);
    covers.set(r.album_id, list);
  }
  return rows.map((r) => ({ ...albumDict(r), cover_ids: covers.get(r.id) ?? [] }));
}

/** One album with its days and the people in it. null if it doesn't exist
 *  or has no visible photos. */
export async function getAlbum(db: Db, albumId: string) {
  const [album] = await db.query<Omit<AlbumRow, "photo_count" | "start" | "end">>(
    `SELECT id, title, album_date, access, source FROM albums WHERE id = $1`,
    [albumId],
  );
  if (!album) return null;

  const [stats] = await db.query<{ photo_count: string; start: string | null; end: string | null }>(
    `SELECT count(p.id) AS photo_count, min(p.taken_at) AS start, max(p.taken_at) AS "end"
     FROM photos p JOIN photo_albums pa ON pa.photo_id = p.id
     WHERE pa.album_id = $1 AND p.hidden_at IS NULL`,
    [albumId],
  );
  if (!stats || Number(stats.photo_count) === 0) return null;

  const days = await db.query<{ date: string; count: string }>(
    `SELECT substr(p.taken_at, 1, 10) AS date, count(p.id) AS count
     FROM photos p JOIN photo_albums pa ON pa.photo_id = p.id
     WHERE pa.album_id = $1 AND p.hidden_at IS NULL AND p.taken_at IS NOT NULL
     GROUP BY substr(p.taken_at, 1, 10)
     ORDER BY substr(p.taken_at, 1, 10)`,
    [albumId],
  );

  const people = await db.query<{ id: string; name: string; count: string }>(
    `SELECT pe.id, pe.name, count(pp.photo_id) AS count
     FROM people pe
     JOIN photo_people pp ON pp.person_id = pe.id
     JOIN photo_albums pa ON pa.photo_id = pp.photo_id
     JOIN photos p ON p.id = pp.photo_id
     WHERE pa.album_id = $1 AND p.hidden_at IS NULL
     GROUP BY pe.id, pe.name
     ORDER BY count(pp.photo_id) DESC, pe.name
     LIMIT $2`,
    [albumId, TOP_PEOPLE],
  );

  return {
    ...albumDict({ ...album, ...stats }),
    days: days.map((d) => ({ date: d.date, count: Number(d.count) })),
    people: people.map((p) => ({ id: p.id, name: p.name, count: Number(p.count) })),
  };
}

// The photo columns a result card or the details panel needs.
export const RESULT_COLUMNS = `p.id, p.caption, p.taken_at, p.taken_at_precision, p.location_name, p.tags, p.activities,
  p.content_type, p.subject_type, p.setting_type, p.sharpness, p.face_clarity_score,
  p.primary_focus, p.indoor_outdoor, p.hidden_at`;

export interface PhotoRow {
  id: string;
  caption: string | null;
  taken_at: string | null;
  taken_at_precision: string | null;
  location_name: string | null;
  tags: string[] | null;
  activities: string[] | null;
  content_type: string | null;
  subject_type: string | null;
  setting_type: string | null;
  sharpness: string | null;
  face_clarity_score: number | null;
  primary_focus: string | null;
  indoor_outdoor: string | null;
  hidden_at: string | null;
}

export type PersonRef = { id: string; name: string };

export async function attachPeople(db: Db, photoIds: string[]): Promise<Map<string, PersonRef[]>> {
  const out = new Map<string, PersonRef[]>(photoIds.map((id) => [id, []]));
  if (photoIds.length === 0) return out;
  const rows = await db.query<{ photo_id: string; id: string; name: string }>(
    `SELECT pp.photo_id, pe.id, pe.name
     FROM photo_people pp JOIN people pe ON pe.id = pp.person_id
     WHERE pp.photo_id = ANY($1::text[])`,
    [photoIds],
  );
  for (const r of rows) out.get(r.photo_id)?.push({ id: r.id, name: r.name });
  return out;
}

/** Same shape as _result_json in app/api/main.py. */
export function resultJson(p: PhotoRow, people: PersonRef[], score: number) {
  return {
    id: p.id,
    caption: p.caption,
    taken_at: p.taken_at,
    taken_at_precision: p.taken_at_precision,
    thumb_url: `/thumb/${p.id}`,
    score,
    location_name: p.location_name,
    tags: p.tags ?? [],
    people,
    activities: p.activities ?? [],
    content_type: p.content_type,
    subject_type: p.subject_type,
    setting_type: p.setting_type,
    sharpness: p.sharpness,
    face_clarity_score: p.face_clarity_score,
    primary_focus: p.primary_focus,
    indoor_outdoor: p.indoor_outdoor,
    hidden: p.hidden_at !== null,
  };
}

/** Visible photos of one album in taken order (oldest first, undated last).
 *  `day` (YYYY-MM-DD) keeps only that day. */
export async function albumPhotos(
  db: Db,
  albumId: string,
  opts: { day?: string | null; limit: number; offset: number },
) {
  const params: unknown[] = [albumId];
  let dayClause = "";
  if (opts.day) {
    params.push(opts.day);
    dayClause = ` AND substr(p.taken_at, 1, 10) = $${params.length}`;
  }
  params.push(opts.limit + 1, opts.offset);
  const rows = await db.query<PhotoRow>(
    `SELECT ${RESULT_COLUMNS}
     FROM photos p JOIN photo_albums pa ON pa.photo_id = p.id
     WHERE pa.album_id = $1 AND p.hidden_at IS NULL${dayClause}
     ORDER BY p.taken_at ASC NULLS LAST, p.id
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
  );
  const hasMore = rows.length > opts.limit;
  const page = rows.slice(0, opts.limit);
  const people = await attachPeople(db, page.map((p) => p.id));
  return {
    results: page.map((p) => resultJson(p, people.get(p.id) ?? [], 0.0)),
    has_more: hasMore,
  };
}

/** The albums one photo is in, by title. Only albums that have a visible
 *  photo, so a chip never opens an album page that 404s. */
async function albumsForPhoto(db: Db, photoId: string) {
  return db.query<{ id: string; title: string }>(
    `SELECT a.id, a.title
     FROM albums a JOIN photo_albums pa ON pa.album_id = a.id
     WHERE pa.photo_id = $1
       AND EXISTS (
         SELECT 1 FROM photo_albums other JOIN photos op ON op.id = other.photo_id
         WHERE other.album_id = a.id AND op.hidden_at IS NULL
       )
     ORDER BY a.title`,
    [photoId],
  );
}

/** The details panel for one photo. null = not found, or hidden and the
 *  caller isn't an admin (hidden photos look like they don't exist). */
export async function photoInfo(db: Db, photoId: string, isAdmin: boolean) {
  const [p] = await db.query<{
    id: string;
    caption: string | null;
    taken_at: string | null;
    taken_at_precision: string | null;
    location_name: string | null;
    description: string | null;
    tags: string[] | null;
    activities: string[] | null;
    content_type: string | null;
    subject_type: string | null;
    primary_focus: string | null;
    indoor_outdoor: string | null;
    setting_type: string | null;
    sharpness: string | null;
    face_clarity_score: number | null;
    hidden_at: string | null;
  }>(
    `SELECT id, caption, taken_at, taken_at_precision, location_name, description, tags, activities,
            content_type, subject_type, primary_focus, indoor_outdoor, setting_type,
            sharpness, face_clarity_score, hidden_at
     FROM photos WHERE id = $1`,
    [photoId],
  );
  if (!p || (p.hidden_at !== null && !isAdmin)) return null;

  const people = await db.query<PersonRef>(
    `SELECT pe.id, pe.name FROM people pe
     JOIN photo_people pp ON pp.person_id = pe.id
     WHERE pp.photo_id = $1`,
    [photoId],
  );
  const albums = await albumsForPhoto(db, photoId);

  return {
    id: photoId,
    caption: p.caption,
    taken_at: p.taken_at,
    taken_at_precision: p.taken_at_precision,
    location_name: p.location_name,
    description: p.description,
    tags: p.tags ?? [],
    people: people.map((r) => ({ id: r.id, name: r.name })),
    activities: p.activities ?? [],
    content_type: p.content_type,
    subject_type: p.subject_type,
    primary_focus: p.primary_focus,
    indoor_outdoor: p.indoor_outdoor,
    setting_type: p.setting_type,
    sharpness: p.sharpness,
    face_clarity_score: p.face_clarity_score,
    hidden: p.hidden_at !== null,
    albums: albums.map((a) => ({ id: a.id, title: a.title })),
  };
}

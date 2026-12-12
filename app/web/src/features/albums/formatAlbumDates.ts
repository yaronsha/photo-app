const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

interface Ymd {
  y: number;
  m: number; // 0-based
  d: number;
}

/** Read the date part of a taken_at string as written (EXIF local time),
 *  never shifted by the viewer's time zone. */
function ymd(iso: string | null | undefined): Ymd | null {
  const m = iso ? /^(\d{4})-(\d{2})-(\d{2})/.exec(iso) : null;
  return m ? { y: Number(m[1]), m: Number(m[2]) - 1, d: Number(m[3]) } : null;
}

/** "May 8, 2019", "May 7–30, 2019", "Feb 19 – Mar 2, 2019", "1962–2009". */
export function formatAlbumRange(start: string | null, end: string | null): string {
  const a = ymd(start);
  const b = ymd(end) ?? a;
  if (!a || !b) return '';
  if (a.y !== b.y) return `${a.y}–${b.y}`;
  if (a.m !== b.m) return `${MONTHS[a.m]} ${a.d} – ${MONTHS[b.m]} ${b.d}, ${a.y}`;
  if (a.d !== b.d) return `${MONTHS[a.m]} ${a.d}–${b.d}, ${a.y}`;
  return `${MONTHS[a.m]} ${a.d}, ${a.y}`;
}

/** Short form for album cards: "May 2019", "Feb – Mar 2019", "1962–2009". */
export function formatAlbumMonth(start: string | null, end: string | null): string {
  const a = ymd(start);
  const b = ymd(end) ?? a;
  if (!a || !b) return '';
  if (a.y !== b.y) return `${a.y}–${b.y}`;
  if (a.m !== b.m) return `${MONTHS[a.m]} – ${MONTHS[b.m]} ${a.y}`;
  return `${MONTHS[a.m]} ${a.y}`;
}

/** "Tue, Feb 19" for a YYYY-MM-DD day. */
export function formatDay(day: string): string {
  if (/^\d{4}$/.test(day)) return day; // a year-only group (old prints)
  const p = ymd(day);
  if (!p) return day;
  const wd = new Date(Date.UTC(p.y, p.m, p.d)).getUTCDay();
  return `${WEEKDAYS[wd]}, ${MONTHS[p.m]} ${p.d}`;
}

/** "Mar 15, 2019" for a stored album_date. */
export function formatShortDate(iso: string | null): string {
  const p = ymd(iso);
  return p ? `${MONTHS[p.m]} ${p.d}, ${p.y}` : '';
}

export function photoCount(n: number): string {
  return `${n.toLocaleString('en-US')} photo${n === 1 ? '' : 's'}`;
}

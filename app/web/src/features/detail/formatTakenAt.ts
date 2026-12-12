const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Date-only strings are read as a local date; `new Date('2014-03-30')` would mean UTC midnight. */
function parse(str: string | null | undefined): Date | null {
  if (!str) return null;
  const m = DATE_ONLY.exec(str);
  const d = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date(str);
  return isNaN(d.getTime()) ? null : d;
}

export type DatePrecision = 'year' | null | undefined;

/** Year-only dates (old prints) show just the year: the day and time are made up. */
export function formatDate(str: string | null | undefined, precision?: DatePrecision): string {
  if (!str) return '';
  if (precision === 'year') return str.slice(0, 4);
  const d = parse(str);
  if (!d) return str.slice(0, 10);
  return d.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
}

export function formatTime(str: string | null | undefined, precision?: DatePrecision): string {
  if (!str || precision === 'year' || DATE_ONLY.test(str)) return '';
  const d = parse(str);
  return d ? d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' }) : '';
}

export function formatWeekday(str: string | null | undefined, precision?: DatePrecision): string {
  if (precision === 'year') return '';
  const d = parse(str);
  return d ? d.toLocaleDateString('en-US', { weekday: 'long' }) : '';
}

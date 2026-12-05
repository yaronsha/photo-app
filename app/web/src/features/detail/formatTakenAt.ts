function parse(str: string | null | undefined): Date | null {
  if (!str) return null;
  const d = new Date(str);
  return isNaN(d.getTime()) ? null : d;
}

export function formatDate(str: string | null | undefined): string {
  if (!str) return '';
  const d = parse(str);
  if (!d) return str.slice(0, 10);
  return d.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
}

export function formatTime(str: string | null | undefined): string {
  const d = parse(str);
  return d ? d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' }) : '';
}

export function formatWeekday(str: string | null | undefined): string {
  const d = parse(str);
  return d ? d.toLocaleDateString('en-US', { weekday: 'long' }) : '';
}

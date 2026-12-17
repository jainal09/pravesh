// Times of day as typed and shown on the Windows page: 24-hour (13:30) or 12-hour (1:30 PM).
// The server always stores 24-hour "HH:MM". No DOM here, so tests and the worker can use it.

export type Clock = '12' | '24';

/** "13:05" as "13:05", or as "1:05 PM". */
export function showClock(t24: string, c: Clock): string {
  if (c === '24') return t24;
  const [hh, mm] = t24.split(':').map(Number);
  return `${hh % 12 || 12}:${String(mm).padStart(2, '0')} ${hh < 12 ? 'AM' : 'PM'}`;
}

/**
 * A typed time as 24-hour "HH:MM", or null. Takes "9", "930", "0930", "9:30", "9.30", "21:30",
 * and with am/pm "9pm", "9:30 PM", "12 am" (midnight).
 */
export function parseTime(text: string): string | null {
  const m = text.trim().toLowerCase().replace(/\s+/g, '').match(/^(\d{1,2})(?:[:.]?(\d{2}))?(a|am|p|pm)?\.?$/);
  if (!m) return null;
  let hh = Number(m[1]);
  const mm = m[2] === undefined ? 0 : Number(m[2]);
  if (m[3]) {
    if (hh < 1 || hh > 12) return null;
    hh = (hh % 12) + (m[3].startsWith('p') ? 12 : 0);
  }
  if (hh > 23 || mm > 59) return null;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

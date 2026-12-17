// Times of day as typed and shown: 24-hour (13:30) or 12-hour (1:30 PM), one choice per device that
// every screen follows (dashboard, scanner, help desk, pass). The server, exports and the Changes list
// stay 24-hour. No DOM needed here, so tests and the worker can load it.

import { fmtTime as time24, fmtTimeSec as sec24 } from './core';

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

const KEY = 'pv_clock';

/** This device's choice, or its own clock setting until one is made. */
export function clockPref(): Clock {
  try {
    const v = typeof localStorage === 'undefined' ? null : localStorage.getItem(KEY);
    if (v === '12' || v === '24') return v;
  } catch {
    // private mode: fall through
  }
  try {
    const cycle = new Intl.DateTimeFormat(undefined, { hour: 'numeric' }).resolvedOptions().hourCycle;
    return cycle === 'h11' || cycle === 'h12' ? '12' : '24';
  } catch {
    return '24';
  }
}

/** Keep the choice on this device and tell the open page (event "pv:clock") so it can redraw. */
export function setClockPref(c: Clock): void {
  try {
    localStorage.setItem(KEY, c);
  } catch {
    // not kept: fine for this visit
  }
  // Only in a browser page; written loosely so the worker's types accept it too.
  const g = globalThis as unknown as { dispatchEvent?: (e: unknown) => boolean; CustomEvent?: new (type: string, init?: unknown) => unknown };
  if (g.dispatchEvent && g.CustomEvent) g.dispatchEvent(new g.CustomEvent('pv:clock', { detail: c }));
}

/** A time of day on the event clock (IST), the way this device shows times: "13:05" or "1:05 PM". */
export const clockTime = (ms: number): string => showClock(time24(ms), clockPref());

/** The same with seconds: "13:05:42" or "1:05:42 PM". */
export function clockTimeSec(ms: number): string {
  const s = sec24(ms);
  if (clockPref() === '24') return s;
  return showClock(s.slice(0, 5), '12').replace(/ (AM|PM)$/, `:${s.slice(6, 8)} $1`);
}

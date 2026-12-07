// Code shared by the Worker and the browser bundles. Keep it dependency-free and small.

export const KINDS = ['quiz', 'conference', 'breakfast', 'lunch', 'high_tea'] as const;
export type Kind = (typeof KINDS)[number];

export const KIND_BIT: Record<Kind, number> = {
  quiz: 1,
  conference: 2,
  breakfast: 4,
  lunch: 8,
  high_tea: 16,
};

export const KIND_LABEL: Record<Kind, string> = {
  quiz: 'Quiz',
  conference: 'Conference',
  breakfast: 'Breakfast',
  lunch: 'Lunch',
  high_tea: 'High tea',
};

/** The letter on an event's sign (the disc next to its name, like a line on a metro map). */
export const KIND_LETTER: Record<Kind, string> = {
  quiz: 'Q',
  conference: 'C',
  breakfast: 'B',
  lunch: 'L',
  high_tea: 'H',
};

export const isKind = (k: unknown): k is Kind => typeof k === 'string' && (KINDS as readonly string[]).includes(k);
export const isMeal = (k: Kind) => k === 'breakfast' || k === 'lunch' || k === 'high_tea';

export function maskToKinds(mask: number): Kind[] {
  return KINDS.filter((k) => (mask & KIND_BIT[k]) !== 0);
}

// ---- Time. Everything is stored in UTC ms and shown in IST (UTC+05:30, no DST). ----

const IST_MS = 330 * 60_000;

/** "2026-12-10" + "12:30" (IST) -> UTC epoch ms. */
export function istToUtc(date: string, hhmm: string): number {
  const [y, m, d] = date.split('-').map(Number);
  const [hh, mm] = hhmm.split(':').map(Number);
  return Date.UTC(y, m - 1, d, hh, mm) - IST_MS;
}

/** UTC ms -> { date: "YYYY-MM-DD", time: "HH:MM" } in IST. */
export function utcToIst(ms: number): { date: string; time: string } {
  const iso = new Date(ms + IST_MS).toISOString();
  return { date: iso.slice(0, 10), time: iso.slice(11, 16) };
}

export const fmtTime = (ms: number) => utcToIst(ms).time;
export const fmtTimeSec = (ms: number) => new Date(ms + IST_MS).toISOString().slice(11, 19);

export function fmtDay(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][dt.getUTCDay()];
  const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][m - 1];
  return `${wd} ${d} ${mon}`;
}

export const todayIst = (now = Date.now()) => utcToIst(now).date;

// ---- Check-in results ----

export type ResultCode = 'ok' | 'duplicate' | 'not_eligible' | 'no_window' | 'unknown';

/** Compact result stored on the attendee row and shown on the pass page. */
export interface LastScan {
  r: ResultCode;
  k: Kind;
  l: string; // checkpoint label
  t: number; // when this scan happened
  at?: number; // duplicate: time of the original check-in
  s?: number; // no_window: window start
  e?: number; // no_window: window end
}

export interface CheckpointLite {
  id: number;
  kind: Kind;
  label: string;
  start: number;
  end: number;
}

const lc = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);

/** One short human sentence for a result, used by the scanner, manual mode and the pass page. */
export function resultLine(r: ResultCode, kind: Kind, label: string, at?: number, s?: number, e?: number): string {
  const meal = isMeal(kind);
  switch (r) {
    case 'ok':
      return meal ? `${label}: enjoy your meal` : `${label}: checked in`;
    case 'duplicate':
      return meal
        ? `Already had ${lc(KIND_LABEL[kind])}${at ? ` at ${fmtTime(at)}` : ''}`
        : `Already checked in to ${lc(label)}${at ? ` at ${fmtTime(at)}` : ''}`;
    case 'not_eligible':
      return meal ? `Not registered for ${lc(KIND_LABEL[kind])}` : `Not registered for the ${lc(KIND_LABEL[kind])}`;
    case 'no_window':
      return s && e ? `${label} is open ${fmtTime(s)}–${fmtTime(e)}` : `${label} is closed now`;
    case 'unknown':
      return 'Invalid pass';
  }
}

/** Pick the checkpoint whose window contains `now`; prefer `preferId` if it is open. */
export function activeCheckpoint<T extends CheckpointLite>(list: T[], now: number, preferId?: number): T | undefined {
  const open = list.filter((c) => c.start <= now && now < c.end);
  return open.find((c) => c.id === preferId) ?? open.sort((a, b) => b.start - a.start)[0];
}

/** The registration code printed on the pass: the attendee number, at least four digits. */
export const regCode = (id: number) => String(id).padStart(4, '0');

/** A typed registration code ("0123", "#123", "123") as an attendee id, or null. */
export function idFromCode(text: string): number | null {
  const m = text.trim().match(/^#?\s*(\d{1,9})$/);
  const n = m ? Number(m[1]) : 0;
  return n > 0 ? n : null;
}

/** Pull the pass token out of a scanned QR: a full pass URL or a bare token. */
export function tokenFromQr(text: string): string | null {
  const t = text.trim();
  const m = t.match(/\/p\/([A-Za-z0-9_-]{16,64})(?:[/?#]|$)/);
  if (m) return m[1];
  return /^[A-Za-z0-9_-]{16,64}$/.test(t) ? t : null;
}

/** Lowercase, strip accents, collapse spaces. Used for local search. */
export function fold(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function normEmail(s: string): string {
  return s.trim().toLowerCase();
}

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

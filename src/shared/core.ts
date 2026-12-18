// Code shared by the Worker and the browser bundles. Keep it dependency-free and small.

// In the order of the day. high_tea is evening tea (its id predates morning tea).
export const KINDS = ['quiz', 'conference', 'breakfast', 'morning_tea', 'lunch', 'high_tea'] as const;
export type Kind = (typeof KINDS)[number];

export const KIND_BIT: Record<Kind, number> = {
  quiz: 1,
  conference: 2,
  breakfast: 4,
  lunch: 8,
  high_tea: 16,
  morning_tea: 32,
};

export const KIND_LABEL: Record<Kind, string> = {
  quiz: 'Quiz',
  conference: 'Conference',
  breakfast: 'Breakfast',
  morning_tea: 'Morning tea',
  lunch: 'Lunch',
  high_tea: 'Evening tea',
};

/** The letter on an event's sign (the disc next to its name, like a line on a metro map). */
export const KIND_LETTER: Record<Kind, string> = {
  quiz: 'Q',
  conference: 'C',
  breakfast: 'B',
  morning_tea: 'M',
  lunch: 'L',
  high_tea: 'E',
};

export const isKind = (k: unknown): k is Kind => typeof k === 'string' && (KINDS as readonly string[]).includes(k);
/** Columns the registrants list can be sorted by; a "-" in front sorts the other way. */
export const REGISTRANT_SORTS = ['name', 'email', 'college', 'registered', 'emailed', 'checked_in'] as const;
export type RegistrantSort = (typeof REGISTRANT_SORTS)[number];
export const isRegistrantSort = (k: unknown): k is RegistrantSort => typeof k === 'string' && (REGISTRANT_SORTS as readonly string[]).includes(k);

/**
 * Whether someone can check in at a window, as the scanner (SQL in checkin.ts) and the desk
 * (isEligible) decide it: an "everyone" window lets anyone in; otherwise they must be registered for
 * the window's event, or for its forKind instead (quiz-day meals: the quiz), on day 0 or that window's
 * day; and a window for one sheet value (Quiz Category = Junior Quiz) also needs that value.
 */
export function canCheckInAt(
  w: { kind: Kind; dayId: number; everyone: boolean; forKind: Kind | null; forCol: string | null; forVal: string | null },
  eligibility: readonly { kind: Kind; day: number }[],
  raw: Readonly<Record<string, string | undefined>> = {},
): boolean {
  if (w.everyone) return true;
  const need = w.forKind ?? w.kind;
  if (!eligibility.some((e) => e.kind === need && (e.day === 0 || e.day === w.dayId))) return false;
  return !w.forCol || (raw[w.forCol] ?? '') === w.forVal;
}

export const isMeal = (k: Kind) => k === 'breakfast' || k === 'morning_tea' || k === 'lunch' || k === 'high_tea';

/**
 * Windows in the organisers' order: by day, then as arranged on the Windows page (pos), else by time.
 * pos 0 means the day was never arranged.
 */
export function windowOrder(a: { dayId: number; pos: number; start: number; id: number }, b: { dayId: number; pos: number; start: number; id: number }): number {
  if (a.dayId !== b.dayId) return a.start - b.start;
  return a.pos - b.pos || a.start - b.start || a.id - b.id;
}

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

export type ResultCode = 'ok' | 'duplicate' | 'not_eligible' | 'no_window' | 'unknown' | 'cancelled';

/** Compact result stored on the attendee row and shown on the pass page. */
export interface LastScan {
  r: ResultCode;
  k: Kind;
  l: string; // checkpoint label
  t: number; // when this scan happened
  at?: number; // duplicate: time of the original check-in
  s?: number; // no_window: window start
  e?: number; // no_window: window end
  f?: Kind; // not_eligible: the window is for people registered for this event instead
  v?: string; // not_eligible: the window is only for this value of a sheet column ("Junior Quiz")
  q?: string; // ok: the window's tag line, shown on the pass ("A refreshing break to rejuvenate your mind…")
}

export interface CheckpointLite {
  id: number;
  kind: Kind;
  label: string;
  start: number;
  end: number;
}

const lc = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);

/** Who a window lets in: people registered for `forKind` when set (meals on the quiz day), else for its own kind. */
export const admits = (c: { kind: Kind; forKind?: Kind | null }): Kind => c.forKind ?? c.kind;

/** Details for resultLine. */
export interface ResultMore {
  at?: number; // duplicate: time of the first check-in
  s?: number; // no_window: window start
  e?: number; // no_window: window end
  forKind?: Kind | null; // not_eligible: the window is for people registered for this event instead
  forVal?: string | null; // not_eligible: the window is only for this value of a sheet column
}

/** One short human sentence for a result, used by the scanner, manual mode and the pass page. */
export function resultLine(r: ResultCode, kind: Kind, label: string, more: ResultMore = {}): string {
  const meal = isMeal(kind);
  const { at, s, e, forKind, forVal } = more;
  switch (r) {
    case 'ok':
      return meal ? `${label}: enjoy your meal` : `${label}: checked in`;
    case 'duplicate':
      return meal
        ? `Already had ${lc(label)}${at ? ` at ${fmtTime(at)}` : ''}`
        : `Already checked in to ${lc(label)}${at ? ` at ${fmtTime(at)}` : ''}`;
    case 'not_eligible':
      if (forVal) return `${label} is only for ${forVal}`;
      if (forKind && forKind !== kind) return `${label} today is for ${lc(KIND_LABEL[forKind])} participants`;
      return meal ? `Not registered for ${lc(KIND_LABEL[kind])}` : `Not registered for the ${lc(KIND_LABEL[kind])}`;
    case 'no_window':
      return s && e ? `${label} is open ${fmtTime(s)}–${fmtTime(e)}` : `${label} is closed now`;
    case 'unknown':
      return 'Invalid pass';
    case 'cancelled':
      return 'Registration cancelled';
  }
}

/**
 * The counter a scanner phone or desk laptop starts on, or undefined to make the volunteer choose.
 * It never guesses between counters open together (registration and breakfast at 07:45): checking
 * people in at the wrong counter marks them as having had that meal. So it takes the device's last
 * choice if that is open, else the only open window, else (before anything opens) the only window
 * that opens next.
 */
export function startingCheckpoint<T extends CheckpointLite>(list: T[], now: number, lastId?: number): T | undefined {
  const open = list.filter((c) => c.start <= now && now < c.end);
  const last = list.find((c) => c.id === lastId);
  if (last && open.includes(last)) return last;
  if (open.length) return open.length === 1 ? open[0] : undefined;
  if (last && last.end > now) return last;
  const upcoming = list.filter((c) => c.start > now);
  const first = Math.min(...upcoming.map((c) => c.start));
  const next = upcoming.filter((c) => c.start === first);
  if (next.length) return next.length === 1 ? next[0] : undefined;
  return last;
}

/**
 * The scanner page's version. An open page keeps running its code until it reloads, so bump this when a
 * scanner change must reach phones that already have the page open: the window list then answers an older
 * scanner page with "log in again", and the login page sends the signed-in volunteer straight back to the
 * new scanner (once per browser and version; see oldScannerPage in worker/admin/me.ts).
 * 2: asks which counter when several windows are open (18 Dec).
 */
export const SCANNER_VERSION = 2;

/** The window a volunteer chose on this scanner phone, and when. */
export interface ScannerChoice { id: number; at: number }

/** What a scanner phone should do: scan for a window, ask which counter it is at, or nothing to scan for. */
export type ScannerPick<T> = { use: T } | { ask: T[] } | { none: true };

/**
 * The window a scanner phone scans for.
 * - A window the volunteer chose today stays until it ends (one chosen after it had ended: for the rest of
 *   that day). A choice from an earlier day (practice, or an older phone that kept no time) does not count.
 * - Otherwise the window open now. When several are open the phone asks which counter it is at, because a
 *   guess puts a breakfast table's scans on registration. The same before opening, when several open together.
 * - After the last window: the window chosen today, if any.
 * `list` must be in the organisers' order (windowOrder); a question lists the windows in that order.
 */
export function scannerWindow<T extends CheckpointLite>(list: T[], now: number, chosen?: ScannerChoice): ScannerPick<T> {
  const today = utcToIst(now).date;
  const mine = chosen && chosen.at > 0 && utcToIst(chosen.at).date === today ? list.find((c) => c.id === chosen.id) : undefined;
  if (mine && chosen && (now < mine.end || mine.end <= chosen.at)) return { use: mine };
  const open = list.filter((c) => c.start <= now && now < c.end);
  if (open.length) return open.length === 1 ? { use: open[0] } : { ask: open };
  const upcoming = list.filter((c) => c.start > now);
  if (!upcoming.length) return mine ? { use: mine } : { none: true };
  const first = Math.min(...upcoming.map((c) => c.start));
  const next = upcoming.filter((c) => c.start === first);
  return next.length === 1 ? { use: next[0] } : { ask: next };
}

/** Pick the checkpoint whose window contains `now`; prefer `preferId` if it is open. */
export function activeCheckpoint<T extends CheckpointLite>(list: T[], now: number, preferId?: number): T | undefined {
  const open = list.filter((c) => c.start <= now && now < c.end);
  return open.find((c) => c.id === preferId) ?? open.sort((a, b) => b.start - a.start)[0];
}

/** The registration code printed on the pass: the attendee number, at least four digits. */
/** Every registration code is shown with this in front ("QC-0123"), for the QuizCon feel. Nobody has to type it. */
export const CODE_PREFIX = 'QC-';
/** A registration code's digits: "0123". */
export const regDigits = (id: number) => String(id).padStart(4, '0');
/** The registration code as shown on passes, emails, exports and screens: "QC-0123". */
export const regCode = (id: number) => CODE_PREFIX + regDigits(id);

/** A typed registration code ("0123", "123", "#123", "QC-0123", "qc 0123") as an attendee id, or null. */
export function idFromCode(text: string): number | null {
  const m = text.trim().match(/^(?:qc)?[\s-]*#?\s*(\d{1,9})$/i);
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

// ---- People in the registration sheet ----

// Misspellings of the big mail providers seen in hand-typed sheets. Only exact domains are fixed.
const DOMAIN_FIX: Record<string, string> = {
  gmail: 'gmail.com', gmailcom: 'gmail.com', 'gmail.con': 'gmail.com', 'gmail.co': 'gmail.com', 'gmail.cm': 'gmail.com',
  'gmail.om': 'gmail.com', 'gmail.comm': 'gmail.com', 'gmail.cmo': 'gmail.com', 'gmail.coom': 'gmail.com',
  'gamil.com': 'gmail.com', 'gmial.com': 'gmail.com', 'gmal.com': 'gmail.com', 'gmaill.com': 'gmail.com',
  'gnail.com': 'gmail.com', 'gmali.com': 'gmail.com', 'gmil.com': 'gmail.com', 'gmai.com': 'gmail.com',
  'yahoo.con': 'yahoo.com', 'yahoo.co.on': 'yahoo.co.in', yahoocom: 'yahoo.com',
  'hotmail.con': 'hotmail.com', 'outlook.con': 'outlook.com', 'icloud.con': 'icloud.com',
};

/**
 * An email typed into a sheet, cleaned up: spaces dropped, lowercased, and an obvious provider
 * typo fixed ("gmail.con", "@ gamil.com", "@gmail"). email is '' when it still is not an address.
 */
export function fixEmail(raw: string): { email: string; fixed: boolean } {
  const plain = normEmail(raw);
  let e = plain.replace(/^mailto:/, '').replace(/\s+/g, '').replace(/[.,;]+$/, '');
  const at = e.lastIndexOf('@');
  if (at > 0) {
    const domain = e.slice(at + 1);
    if (DOMAIN_FIX[domain]) e = e.slice(0, at + 1) + DOMAIN_FIX[domain];
  }
  if (!EMAIL_RE.test(e) || e.length > 254) return { email: '', fixed: false };
  return { email: e, fixed: e !== plain };
}

const TITLES = new Set(['dr', 'prof', 'mr', 'mrs', 'ms', 'miss', 'pt']);

/** A name for matching: no case, accents, punctuation or titles ("Dr.", "(PT)"), words in any order. */
export function nameKey(name: string): string {
  return fold(name)
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .split(' ')
    .filter((w) => w && !TITLES.has(w))
    .sort()
    .join(' ');
}

/** The last 10 digits of a phone number ("+91 98250 13007" -> "9825013007"), or '' if too short. */
export function phoneKey(phone: string | null | undefined): string {
  const d = (phone ?? '').replace(/\D/g, '');
  return d.length >= 8 ? d.slice(-10) : '';
}

/** The whole sheet row as stored with a person, within sane limits (150 columns, 2000 characters a cell). */
export function clipRaw(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    let n = 0;
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (++n > 150) break;
      if (val === null || val === undefined) continue;
      out[k.slice(0, 200)] = String(val).slice(0, 2000);
    }
  }
  return out;
}

/**
 * One person in the registration sheet. Several people can share an email (a team captain often
 * types theirs for the whole team), so the key is the email plus the name; without an email the
 * name and phone. Stored as attendees.match_key, which is unique.
 */
export function personKey(email: string, name: string, phone?: string | null): string {
  return email ? `${email}\n${nameKey(name)}` : `\n${nameKey(name)}\n${phoneKey(phone)}`;
}

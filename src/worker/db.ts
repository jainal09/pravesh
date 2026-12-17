// Small helpers shared by the Worker routes.

import type { Context } from 'hono';
import type { Checkpoint, Day } from '../shared/api';
import { isKind, utcToIst, type Kind } from '../shared/core';
import { SESSION_SQL, sessionIdFrom, userFromRow } from './auth';
import type { AppEnv, AuthUser } from './env';
import { HttpError } from './util';

/** D1 allows at most 100 bound parameters per statement. */
export const MAX_PARAMS = 100;

export function chunk<T>(list: T[], size = MAX_PARAMS): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/** "?1, ?2, ..." for an IN list, optionally starting after `offset` other parameters. */
export const placeholders = (n: number, offset = 0) => Array.from({ length: n }, (_, i) => `?${i + 1 + offset}`).join(', ');

/**
 * When a check-in happened. Scanner check-ins are validated against the server clock,
 * so their server time is the real time. Manual ones happen offline, so the laptop's clock wins.
 */
export const T = (a: string) => `(CASE WHEN ${a}.source = 'manual' THEN COALESCE(${a}.client_time, ${a}.server_time) ELSE ${a}.server_time END)`;

export const DAYS_SQL = 'SELECT id, date, label FROM event_days WHERE deleted_at IS NULL ORDER BY date';

/**
 * After windows are hidden or brought back: each affected person's first check-in counts only live
 * windows, and so does the "people checked in" counter. `ids` is a JSON list of window ids.
 */
export const recountStatements = (db: D1Database, ids: string): D1PreparedStatement[] => [
  db.prepare(
    `UPDATE attendees SET first_checkin_at = (
       SELECT MIN(${T('c')}) FROM checkins c JOIN checkpoints p ON p.id = c.checkpoint_id
       WHERE c.attendee_id = attendees.id AND c.status = 'ok' AND p.deleted_at IS NULL)
     WHERE id IN (SELECT attendee_id FROM checkins WHERE checkpoint_id IN (SELECT value FROM json_each(?1)))`,
  ).bind(ids),
  db.prepare("UPDATE meta SET value = (SELECT COUNT(*) FROM attendees WHERE first_checkin_at IS NOT NULL AND is_test = 0) WHERE key = 'people_checked_in'"),
];

/** A line in the Changes list (Data page): who changed what. Called after the change succeeded. */
export async function logChange(db: D1Database, who: string, what: string): Promise<void> {
  await db.prepare('INSERT INTO changes (at, who, what) VALUES (?1, ?2, ?3)').bind(Date.now(), who, what.slice(0, 500)).run();
}

/** "Lunch (Conference day)": a window by its name and day, for the Changes list. */
export const WINDOW_NAME_SQL = (cp: string) =>
  `(SELECT w.label || ' (' || d.label || ')' FROM checkpoints w JOIN event_days d ON d.id = w.day_id WHERE w.id = ${cp})`;
/** The practice clock (Test passes page): test passes are checked as if it were this time. */
export const PRACTICE_SQL = "SELECT key, value FROM meta WHERE key IN ('practice_at', 'practice_cp', 'practice_set')";
const practiceValue = (r: D1Result | undefined, key: string) =>
  Number((r?.results as { key: string; value: string }[] | undefined)?.find((x) => x.key === key)?.value) || null;
/**
 * The practice clock's time, or null when it is off. It turns itself off at midnight (IST) after it
 * was turned on, so a practice session can never be left running into the event day.
 */
export function practiceAt(r: D1Result | undefined, now = Date.now()): number | null {
  const at = practiceValue(r, 'practice_at');
  const set = practiceValue(r, 'practice_set');
  return at && set && utcToIst(set).date === utcToIst(now).date ? at : null;
}
/** The window it was set to, so the Test passes page shows that choice again. */
export const practiceCp = (r: D1Result | undefined): number | null => (practiceAt(r) ? practiceValue(r, 'practice_cp') : null);
/** Every window, in the organisers' order (see windowOrder): by day, then as arranged, else by time. */
export const CHECKPOINTS_SQL = `SELECT id, day_id, kind, label, start_at, end_at, everyone_eligible, for_kind, for_col, for_val, tagline, position
  FROM checkpoints WHERE deleted_at IS NULL ORDER BY (SELECT date FROM event_days d WHERE d.id = checkpoints.day_id), position, start_at, id`;
/** The position for a new window on day ?N: last, if the day was arranged by hand; else 0 (by time). */
export const NEW_POSITION_SQL = (day: string) =>
  `(SELECT CASE WHEN MAX(position) > 0 THEN MAX(position) + 1 ELSE 0 END FROM checkpoints WHERE day_id = ${day} AND deleted_at IS NULL)`;

export interface CheckpointDbRow {
  id: number;
  day_id: number;
  kind: string;
  label: string;
  start_at: number;
  end_at: number;
  everyone_eligible: number;
  for_kind: string | null;
  for_col?: string | null;
  for_val?: string | null;
  tagline?: string | null;
  position?: number;
}

export const toDay = (r: Record<string, unknown>): Day => ({ id: r.id as number, date: r.date as string, label: r.label as string });

export function toCheckpoint(r: CheckpointDbRow): Checkpoint {
  return {
    id: r.id,
    dayId: r.day_id,
    kind: (isKind(r.kind) ? r.kind : 'quiz') as Kind,
    label: r.label,
    start: r.start_at,
    end: r.end_at,
    everyone: !!r.everyone_eligible,
    forKind: isKind(r.for_kind) && r.for_kind !== r.kind ? r.for_kind : null,
    forCol: r.for_col && r.for_val ? r.for_col : null,
    forVal: r.for_col && r.for_val ? r.for_val : null,
    tagline: r.tagline || null,
    pos: r.position ?? 0,
  };
}

/** Parse a positive integer route parameter or fail with 404. */
export function idParam(v: string | undefined): number {
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n <= 0) throw new HttpError(404, 'Not found.');
  return n;
}

export async function readJson<T = Record<string, unknown>>(req: { json: <J>() => Promise<J> }): Promise<T> {
  try {
    const body = await req.json<T>();
    if (body && typeof body === 'object') return body;
  } catch {
    // fall through
  }
  throw new HttpError(400, 'Expected a JSON body.');
}

export const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');

export function parseJson<T>(s: unknown, fallback: T): T {
  if (typeof s !== 'string' || !s) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}

export const isUniqueError = (e: unknown) => /UNIQUE|constraint/i.test(String(e));

/**
 * Runs the session lookup and `stmts` in one D1 round trip.
 * Throws 401 when the session is missing or expired; the reads are discarded then.
 */
export async function userBatch(
  c: Context<AppEnv>,
  stmts: D1PreparedStatement[] | ((sessionId: string) => D1PreparedStatement[]),
): Promise<{ user: AuthUser; results: D1Result[] }> {
  const sid = await sessionIdFrom(c);
  if (!sid) throw new HttpError(401, 'Please log in again.');
  const db = c.env.DB;
  const rest = typeof stmts === 'function' ? stmts(sid) : stmts;
  const [sess, ...results] = await db.batch([db.prepare(SESSION_SQL).bind(sid, Date.now()), ...rest]);
  const user = userFromRow(sess.results[0] as Record<string, unknown> | undefined, sid);
  if (!user) throw new HttpError(401, 'Please log in again.');
  return { user, results };
}

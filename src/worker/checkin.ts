import type { Context } from 'hono';
import type { AppEnv } from './env';
import type { ScanResponse } from '../shared/api';
import { SESSION_SQL, sessionIdFrom, userFromRow } from './auth';
import { isKind, type Kind, type LastScan, type ResultCode } from '../shared/core';
import { T, PRACTICE_SQL, practiceAt } from './db';

const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;

const s = (v: unknown, max = 64) => (typeof v === 'string' ? v.slice(0, max) : null);
const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : null);

interface CheckpointRow {
  id: number;
  kind: Kind;
  label: string;
  day_id: number;
  start_at: number;
  end_at: number;
  everyone_eligible: number;
  for_kind: string | null;
  for_col: string | null;
  for_val: string | null;
  tagline: string | null;
}

/** SQL: the attendee with id `param` is a real person, not a test pass. */
export const REAL = (param: string) => `(SELECT is_test FROM attendees WHERE id = ${param}) = 0`;

/** Statements that record a winning check-in and keep the counters in step. */
export function okWrites(db: D1Database, p: {
  id: string; attendeeId: number; checkpointId: number; source: 'scan' | 'manual';
  deviceId: string | null; adminId: number; clientTime: number | null; now: number; lastScan?: LastScan;
}): D1PreparedStatement[] {
  const out = [
    db.prepare(
      `INSERT INTO checkins (id, attendee_id, checkpoint_id, source, device_id, admin_id, client_time, server_time, status, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'ok', ?8)`,
    ).bind(p.id, p.attendeeId, p.checkpointId, p.source, p.deviceId, p.adminId, p.clientTime, p.now),
    // Test passes check in like anyone else but are left out of the counts.
    db.prepare(`UPDATE checkpoints SET ok_count = ok_count + 1 WHERE id = ?1 AND ${REAL('?2')}`).bind(p.checkpointId, p.attendeeId),
    db.prepare(
      `UPDATE meta SET value = CAST(value AS INTEGER) + 1
       WHERE key = 'people_checked_in' AND (SELECT first_checkin_at FROM attendees WHERE id = ?1) IS NULL AND ${REAL('?1')}`,
    ).bind(p.attendeeId),
  ];
  // Same clock as T() in db.ts: server time for scans, the laptop's time for manual check-ins.
  const t = p.source === 'manual' ? (p.clientTime ?? p.now) : p.now;
  out.push(
    p.lastScan
      ? db.prepare(
          'UPDATE attendees SET first_checkin_at = MIN(COALESCE(first_checkin_at, ?1), ?1), scan_v = scan_v + 1, last_scan = ?2 WHERE id = ?3',
        ).bind(t, JSON.stringify(p.lastScan), p.attendeeId)
      : db.prepare('UPDATE attendees SET first_checkin_at = MIN(COALESCE(first_checkin_at, ?1), ?1) WHERE id = ?2').bind(t, p.attendeeId),
  );
  return out;
}

/** POST /api/scan: the scanner's real-time, server-validated check-in. */
export async function scan(c: Context<AppEnv>) {
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);
  const scanId = s(body.scanId);
  const token = s(body.token);
  const code = n(body.code);
  const checkpointId = n(body.checkpointId);
  const deviceId = s(body.deviceId);
  const clientTime = n(body.clientTime);
  const byCode = !token && code !== null && code > 0;
  if (!scanId || !ID_RE.test(scanId) || checkpointId === null || (!token && !byCode)) {
    return c.json({ error: 'Bad scan request.' }, 400);
  }
  const sid = await sessionIdFrom(c);
  if (!sid) return c.json({ error: 'Please log in again.' }, 401);
  const db = c.env.DB;
  // The person: by pass token from the QR, or by registration code (attendee id) typed in.
  const who = byCode ? 'id = ?1' : 'token = ?1';
  const key: string | number = byCode ? code! : TOKEN_RE.test(token!) ? token! : '';

  for (let attempt = 0; attempt < 3; attempt++) {
    const now = Date.now();
    const [sess, att, cp, prior, existing, elig, cat, practice] = await db.batch([
      db.prepare(SESSION_SQL).bind(sid, now),
      db.prepare(`SELECT id, name, cancelled_at, is_test FROM attendees WHERE ${who}`).bind(key),
      db.prepare('SELECT id, kind, label, day_id, start_at, end_at, everyone_eligible, for_kind, for_col, for_val, tagline FROM checkpoints WHERE id = ?1 AND deleted_at IS NULL')
        .bind(checkpointId),
      db.prepare('SELECT attendee_id, checkpoint_id, server_time FROM checkins WHERE id = ?1').bind(scanId),
      db.prepare(
        `SELECT ${T('c')} AS server_time, c.source, c.device_id, a.username FROM checkins c LEFT JOIN admins a ON a.id = c.admin_id
         WHERE c.attendee_id = (SELECT id FROM attendees WHERE ${who}) AND c.checkpoint_id = ?2 AND c.status = 'ok'`,
      ).bind(key, checkpointId),
      db.prepare(
        `SELECT 1 AS e FROM eligibility
         WHERE attendee_id = (SELECT id FROM attendees WHERE ${who})
           AND kind = (SELECT COALESCE(for_kind, kind) FROM checkpoints WHERE id = ?2)
           AND day IN (0, (SELECT day_id FROM checkpoints WHERE id = ?2)) LIMIT 1`,
      ).bind(key, checkpointId),
      // A window for one sheet value (Quiz Category = Junior Quiz): does this person have it?
      db.prepare(
        `SELECT 1 AS e FROM attendees a, json_each(a.raw_json) j, checkpoints p
         WHERE a.${who} AND p.id = ?2 AND p.for_col IS NOT NULL AND j.key = p.for_col AND j.value = p.for_val LIMIT 1`,
      ).bind(key, checkpointId),
      db.prepare(PRACTICE_SQL),
    ]);

    const user = userFromRow(sess.results[0] as Record<string, unknown> | undefined, sid);
    if (!user) return c.json({ error: 'Please log in again.' }, 401);
    const point = cp.results[0] as CheckpointRow | undefined;
    if (!point || !isKind(point.kind)) return c.json({ error: 'This checkpoint no longer exists. Reload the list.' }, 409);

    const base = { checkpointId: point.id, kind: point.kind, label: point.label, serverTime: now };
    const person = att.results[0] as { id: number; name: string; cancelled_at: number | null; is_test: number } | undefined;
    if (!person) return c.json<ScanResponse>({ ...base, result: 'unknown' });
    if (person.cancelled_at) return c.json<ScanResponse>({ ...base, result: 'cancelled', name: person.name });

    const replay = prior.results[0] as { attendee_id: number; checkpoint_id: number; server_time: number } | undefined;
    if (replay && replay.attendee_id === person.id && replay.checkpoint_id === point.id) {
      return c.json<ScanResponse>({ ...base, result: 'ok', name: person.name, replay: true });
    }

    let result: ResultCode = 'ok';
    let dup: { server_time: number; source: string; device_id: string | null; username: string | null } | undefined;
    // A test pass goes by the practice clock when it is set; everyone else by the real time.
    const clock = person.is_test ? practiceAt(practice) ?? now : now;
    if (clock < point.start_at || clock >= point.end_at) result = 'no_window';
    else if (!point.everyone_eligible && (!elig.results.length || (point.for_col && !cat.results.length))) result = 'not_eligible';
    else if ((dup = existing.results[0] as typeof dup)) result = 'duplicate';

    const last: LastScan = { r: result, k: point.kind, l: point.label, t: now };
    if (result === 'no_window') Object.assign(last, { s: point.start_at, e: point.end_at });
    // The pass shows the window's tag line under "Lunch: enjoy your meal".
    if (result === 'ok' && point.tagline) last.q = point.tagline;
    const forKind = result === 'not_eligible' && isKind(point.for_kind) && point.for_kind !== point.kind ? point.for_kind : undefined;
    if (forKind) last.f = forKind;
    // Registered for the event but not this sheet value: say who the window is for.
    const forVal = result === 'not_eligible' && elig.results.length && point.for_col && point.for_val ? point.for_val : undefined;
    if (forVal) last.v = forVal;
    if (dup) last.at = dup.server_time;

    if (result !== 'ok') {
      // Answer the scanner first; the history row and pass-page status are written after.
      c.executionCtx.waitUntil(
        db.batch([
          db.prepare(
            `INSERT OR IGNORE INTO scans (id, attendee_id, checkpoint_id, result, source, device_id, admin_id, at)
             VALUES (?1, ?2, ?3, ?4, 'scan', ?5, ?6, ?7)`,
          ).bind(scanId, person.id, point.id, result, deviceId, user.id, now),
          db.prepare('UPDATE attendees SET scan_v = scan_v + 1, last_scan = ?1 WHERE id = ?2').bind(JSON.stringify(last), person.id),
        ]).catch(() => {}),
      );
      const by = dup ? (dup.source === 'manual' ? `${dup.username ?? 'the help desk'} (manual check-in)` : dup.username ?? dup.device_id ?? '') : undefined;
      return c.json<ScanResponse>({
        ...base, result, name: person.name, at: dup?.server_time, by,
        forKind,
        forVal,
        start: result === 'no_window' ? point.start_at : undefined,
        end: result === 'no_window' ? point.end_at : undefined,
      });
    }

    try {
      await db.batch(okWrites(db, {
        id: scanId, attendeeId: person.id, checkpointId: point.id, source: 'scan',
        deviceId, adminId: user.id, clientTime, now, lastScan: last,
      }));
      return c.json<ScanResponse>({ ...base, result: 'ok', name: person.name });
    } catch (e) {
      // Lost a race with another scanner (unique index) or a retry of this scan: read again.
      if (!/UNIQUE|constraint/i.test(String(e))) throw e;
    }
  }
  return c.json({ error: 'Busy, scan again.' }, 503);
}

// Manual check-in for offline laptops: one bootstrap download, then small two-way syncs.

import { Hono } from 'hono';
import type { AppEnv } from './env';
import type { AttendeeRow, CheckinRow, EligRow, ManualPull, ManualSyncResponse } from '../shared/api';
import { KIND_BIT, KINDS, isKind } from '../shared/core';
import { REAL, okWrites } from './checkin';
import {
  CHECKPOINTS_SQL, DAYS_SQL, PRACTICE_SQL, T, chunk, isUniqueError, parseJson, placeholders, practiceAt, readJson, toCheckpoint, toDay,
  userBatch,
  type CheckpointDbRow,
} from './db';
import { HttpError } from './util';

const MAX_ITEMS = 200;
const OVERLAP_MS = 5000;
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const ATTEMPT_RESULTS = new Set(['duplicate', 'not_eligible', 'no_window']);

const KIND_LIST = KINDS.map((k) => `'${k}'`).join(', ');
const BIT_CASE = `CASE e.kind ${KINDS.map((k) => `WHEN '${k}' THEN ${KIND_BIT[k]}`).join(' ')} ELSE 0 END`;
const STATUS_CODE: Record<string, 0 | 1 | 2> = { ok: 0, duplicate_flagged: 1, undone: 2 };

interface CheckinDbRow { id: string; attendee_id: number; checkpoint_id: number; status: string; t: number; source: string }

const checkinCols = `c.id, c.attendee_id, c.checkpoint_id, c.status, ${T('c')} AS t, c.source`;

/** The reads behind every pull. `since` null means everything (bootstrap). */
function pullStatements(db: D1Database, since: number | null, lastAttendeeId: number): D1PreparedStatement[] {
  return [
    // New people, plus anyone a re-upload of the sheet changed since the last pull.
    db.prepare(
      `SELECT a.id, a.name, a.email, a.phone, a.institution,
         COALESCE((SELECT SUM(${BIT_CASE}) FROM eligibility e WHERE e.attendee_id = a.id AND e.day = 0), 0) AS m,
         a.cancelled_at IS NOT NULL AS x, a.is_test AS t,
         (SELECT json_group_object(j.key, j.value) FROM json_each(a.raw_json) j
          WHERE j.key IN (SELECT for_col FROM checkpoints WHERE for_col IS NOT NULL)) AS cats
       FROM attendees a WHERE a.id > ?1 OR a.updated_at > ?2 ORDER BY a.id`,
    ).bind(lastAttendeeId, since === null ? Number.MAX_SAFE_INTEGER : since - OVERLAP_MS),
    // Day-specific eligibility is rare; the kind index keeps this to just those rows.
    db.prepare(`SELECT attendee_id, kind, day FROM eligibility WHERE kind IN (${KIND_LIST}) AND day > 0 AND attendee_id > ?1`).bind(lastAttendeeId),
    since === null
      ? db.prepare(`SELECT ${checkinCols} FROM checkins c`)
      : db.prepare(`SELECT ${checkinCols} FROM checkins c WHERE c.updated_at > ?1`).bind(since - OVERLAP_MS),
    db.prepare(DAYS_SQL),
    db.prepare(CHECKPOINTS_SQL),
    db.prepare(PRACTICE_SQL),
    db.prepare(EPOCH_SQL),
  ];
}

/** Which copy of the data this is: changes when the data is wiped (Data page), so desks start afresh. */
const EPOCH_SQL = "SELECT value FROM meta WHERE key = 'data_epoch'";
const epochOf = (r: D1Result | undefined) => ((r?.results[0] as { value?: string } | undefined)?.value ?? 'initial');

const toCheckinRow = (r: CheckinDbRow): CheckinRow => [
  r.id, r.attendee_id, r.checkpoint_id, STATUS_CODE[r.status] ?? 0, r.t, r.source === 'manual' ? 1 : 0,
];

function buildPull(res: D1Result[], now: number, full: boolean, extra: CheckinDbRow[] = []): ManualPull {
  const [att, elig, chk, days, cps, practice, epoch] = res;
  const attendees: AttendeeRow[] = (att.results as Record<string, unknown>[]).map((r) => {
    const row: AttendeeRow = [
      r.id as number, r.name as string, r.email as string, (r.phone as string | null) ?? '', (r.institution as string | null) ?? '', r.m as number,
    ];
    // Only when needed: flags (1 cancelled, 2 test pass), and the sheet values that windows ask for.
    const flags = (r.x ? 1 : 0) | (r.t ? 2 : 0);
    const cats = parseJson<Record<string, string>>(r.cats, {});
    if (Object.keys(cats).length) row.push(flags, cats);
    else if (flags) row.push(flags);
    return row;
  });
  const eligRows: EligRow[] = [];
  for (const r of elig.results as { attendee_id: number; kind: string; day: number }[]) {
    if (isKind(r.kind)) eligRows.push([r.attendee_id, KIND_BIT[r.kind], r.day]);
  }
  const byId = new Map<string, CheckinDbRow>();
  for (const r of extra) byId.set(r.id, r);
  for (const r of chk.results as unknown as CheckinDbRow[]) byId.set(r.id, r);
  return {
    serverTime: now,
    full,
    attendees,
    elig: eligRows,
    checkins: [...byId.values()].map(toCheckinRow),
    days: (days.results as Record<string, unknown>[]).map(toDay),
    checkpoints: (cps.results as unknown as CheckpointDbRow[]).map(toCheckpoint),
    practiceAt: practiceAt(practice),
    epoch: epochOf(epoch),
  };
}

interface Item {
  id: string;
  type: 'checkin' | 'attempt';
  attendeeId: number;
  checkpointId: number;
  clientTime: number;
  deviceId: string | null;
  result?: string;
}

const posInt = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null);

/** Shape-checks the pushed items. Malformed ones with a usable id come back as rejected. */
function parseItems(raw: unknown, now: number): { items: Item[]; rejected: string[]; order: string[] } {
  if (raw === undefined || raw === null) return { items: [], rejected: [], order: [] };
  if (!Array.isArray(raw)) throw new HttpError(400, 'items must be an array.');
  if (raw.length > MAX_ITEMS) throw new HttpError(400, `Send at most ${MAX_ITEMS} items per sync.`);
  const items: Item[] = [];
  const rejected: string[] = [];
  const order: string[] = [];
  const seen = new Set<string>();
  for (const it of raw as Record<string, unknown>[]) {
    const id = typeof it?.id === 'string' ? it.id : null;
    if (!id || id.length > 64 || seen.has(id)) continue;
    seen.add(id);
    order.push(id);
    const type = it.type === 'checkin' || it.type === 'attempt' ? it.type : null;
    const attendeeId = posInt(it.attendeeId);
    const checkpointId = posInt(it.checkpointId);
    if (!ID_RE.test(id) || !type || !attendeeId || !checkpointId || (type === 'attempt' && !ATTEMPT_RESULTS.has(String(it.result)))) {
      rejected.push(id);
      continue;
    }
    const ct = typeof it.clientTime === 'number' && Number.isFinite(it.clientTime) && it.clientTime > 0 ? Math.trunc(it.clientTime) : now;
    items.push({
      id, type, attendeeId, checkpointId, clientTime: ct,
      deviceId: typeof it.deviceId === 'string' ? it.deviceId.slice(0, 64) : null,
      result: type === 'attempt' ? String(it.result) : undefined,
    });
  }
  return { items, rejected, order };
}

const manual = new Hono<AppEnv>();

/** GET /api/manual/bootstrap: everything a laptop needs to work offline. */
manual.get('/bootstrap', async (c) => {
  const now = Date.now();
  const { results } = await userBatch(c, pullStatements(c.env.DB, null, 0));
  c.header('cache-control', 'no-store');
  return c.json<ManualPull>(buildPull(results, now, true));
});

/** POST /api/manual/sync: push local check-ins and attempts, pull what changed on the server. */
manual.post('/sync', async (c) => {
  const body = await readJson(c.req);
  const db = c.env.DB;
  const since = typeof body.since === 'number' && Number.isFinite(body.since) && body.since > 0 ? Math.trunc(body.since) : 0;
  const lastAttendeeId = typeof body.lastAttendeeId === 'number' && Number.isSafeInteger(body.lastAttendeeId) && body.lastAttendeeId > 0
    ? body.lastAttendeeId : 0;
  const parsed = parseItems(body.items, Date.now());
  // Check-ins from a copy of the data from before it was wiped name people who are gone or are someone
  // else now: refuse them all (the desk drops refused ones) and the desk downloads afresh.
  if (typeof body.epoch === 'string' && body.epoch !== epochOf(await db.prepare(EPOCH_SQL).all())) parsed.items = [];
  const checkins = parsed.items.filter((i) => i.type === 'checkin');
  const attempts = parsed.items.filter((i) => i.type === 'attempt');

  // A window that now asks for a sheet value (Quiz Category = Junior Quiz): the laptop needs that value
  // for everyone, so send everything again.
  const again = since > 0
    && (await c.env.DB.prepare('SELECT 1 FROM checkpoints WHERE for_col IS NOT NULL AND updated_at > ?1 LIMIT 1').bind(since - OVERLAP_MS).first()) !== null;
  for (let attempt = 0; attempt < 3; attempt++) {
    // ---- Read: session, known ids, attendees, checkpoints, current winners ----
    const reads: D1PreparedStatement[] = [db.prepare('SELECT id FROM checkpoints')];
    const tags: ('chk' | 'scan' | 'att' | 'ok')[] = [];
    const add = (tag: (typeof tags)[number], sql: (ph: string) => string, vals: (string | number)[]) => {
      for (const part of chunk(vals)) {
        reads.push(db.prepare(sql(placeholders(part.length))).bind(...part));
        tags.push(tag);
      }
    };
    const attendeeIds = [...new Set(parsed.items.map((i) => i.attendeeId))];
    const winnerIds = [...new Set(checkins.map((i) => i.attendeeId))];
    add('chk', (ph) => `SELECT ${checkinCols} FROM checkins c WHERE c.id IN (${ph})`, checkins.map((i) => i.id));
    add('scan', (ph) => `SELECT id FROM scans WHERE id IN (${ph})`, attempts.map((i) => i.id));
    add('att', (ph) => `SELECT id FROM attendees WHERE id IN (${ph})`, attendeeIds);
    add('ok', (ph) => `SELECT c.id, c.attendee_id, c.checkpoint_id, ${T('c')} AS t FROM checkins c WHERE c.status = 'ok' AND c.attendee_id IN (${ph})`, winnerIds);

    const { user, results } = await userBatch(c, reads);
    const cpIds = new Set((results[0].results as { id: number }[]).map((r) => r.id));
    const known = new Map<string, CheckinDbRow>();
    const knownScans = new Set<string>();
    const people = new Set<number>();
    const winners = new Map<string, { id: string; t: number }>();
    results.slice(1).forEach((r, i) => {
      const rows = r.results as Record<string, unknown>[];
      if (tags[i] === 'chk') for (const x of rows) known.set(x.id as string, x as unknown as CheckinDbRow);
      else if (tags[i] === 'scan') for (const x of rows) knownScans.add(x.id as string);
      else if (tags[i] === 'att') for (const x of rows) people.add(x.id as number);
      else for (const x of rows) winners.set(`${x.attendee_id}:${x.checkpoint_id}`, { id: x.id as string, t: x.t as number });
    });

    // ---- Decide ----
    const now = Date.now();
    const status = new Map<string, ManualSyncResponse['results'][number]['status']>();
    for (const id of parsed.rejected) status.set(id, 'rejected');
    const writes: D1PreparedStatement[] = [];

    // Oldest first, so within one push the earliest check-in becomes the winner without a demotion.
    const ordered = [...checkins].sort((a, b) => a.clientTime - b.clientTime);
    for (const it of ordered) {
      const prev = known.get(it.id);
      if (prev) {
        // Retry of something already stored: answer with what it is now.
        status.set(it.id, prev.status === 'duplicate_flagged' ? 'duplicate_flagged' : 'ok');
        continue;
      }
      if (!people.has(it.attendeeId) || !cpIds.has(it.checkpointId)) {
        status.set(it.id, 'rejected');
        continue;
      }
      const key = `${it.attendeeId}:${it.checkpointId}`;
      const cur = winners.get(key);
      const ok = () =>
        writes.push(...okWrites(db, {
          id: it.id, attendeeId: it.attendeeId, checkpointId: it.checkpointId, source: 'manual',
          deviceId: it.deviceId, adminId: user.id, clientTime: it.clientTime, now,
        }));
      if (!cur) {
        ok();
      } else if (it.clientTime < cur.t) {
        // This one happened first: the current winner becomes the flagged duplicate.
        writes.push(
          db.prepare(
            `UPDATE checkpoints SET ok_count = ok_count - 1
             WHERE id = ?2 AND EXISTS (SELECT 1 FROM checkins WHERE id = ?1 AND status = 'ok') AND ${REAL('?3')}`,
          ).bind(cur.id, it.checkpointId, it.attendeeId),
          db.prepare(`UPDATE checkins SET status = 'duplicate_flagged', updated_at = ?2 WHERE id = ?1 AND status = 'ok'`).bind(cur.id, now),
        );
        ok();
        if (status.has(cur.id)) status.set(cur.id, 'duplicate_flagged');
      } else {
        writes.push(
          db.prepare(
            `INSERT INTO checkins (id, attendee_id, checkpoint_id, source, device_id, admin_id, client_time, server_time, status, updated_at)
             VALUES (?1, ?2, ?3, 'manual', ?4, ?5, ?6, ?7, 'duplicate_flagged', ?7)`,
          ).bind(it.id, it.attendeeId, it.checkpointId, it.deviceId, user.id, it.clientTime, now),
        );
        status.set(it.id, 'duplicate_flagged');
        continue;
      }
      winners.set(key, { id: it.id, t: it.clientTime });
      status.set(it.id, 'ok');
    }

    for (const it of attempts) {
      if (knownScans.has(it.id)) status.set(it.id, 'recorded');
      else if (!people.has(it.attendeeId) || !cpIds.has(it.checkpointId)) status.set(it.id, 'rejected');
      else {
        writes.push(
          db.prepare(
            `INSERT OR IGNORE INTO scans (id, attendee_id, checkpoint_id, result, source, device_id, admin_id, at)
             VALUES (?1, ?2, ?3, ?4, 'manual', ?5, ?6, ?7)`,
          ).bind(it.id, it.attendeeId, it.checkpointId, it.result!, it.deviceId, user.id, it.clientTime),
        );
        status.set(it.id, 'recorded');
      }
    }

    // ---- Write and pull in one round trip (the batch is one transaction) ----
    const pull = again ? pullStatements(db, null, 0) : pullStatements(db, since || null, lastAttendeeId);
    let res: D1Result[];
    try {
      res = await db.batch([...writes, ...pull]);
    } catch (e) {
      // A scanner or another laptop won the same window between our read and write: decide again.
      if (isUniqueError(e)) continue;
      throw e;
    }
    const out: ManualSyncResponse = {
      ...buildPull(res.slice(writes.length), now, again, [...known.values()]),
      results: parsed.order.map((id) => ({ id, status: status.get(id) ?? 'rejected' })),
    };
    c.header('cache-control', 'no-store');
    return c.json(out);
  }
  throw new HttpError(503, 'Busy, sync again.');
});

export default manual;

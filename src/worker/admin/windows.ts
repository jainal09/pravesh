// Event days and their check-in windows (checkpoints).

import { Hono } from 'hono';
import type { AppEnv } from '../env';
import type { Checkpoint, Day } from '../../shared/api';
import { KIND_LABEL, fmtDay, istToUtc, isKind, type Kind } from '../../shared/core';
import { idParam, isUniqueError, readJson, str, toCheckpoint, toDay, type CheckpointDbRow } from '../db';
import { HttpError } from '../util';
import { FOR_COUNT_SQL } from './upload';

const DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const CP_COLS = 'id, day_id, kind, label, start_at, end_at, everyone_eligible, for_kind, for_col, for_val, tagline';

/** Default windows for a new day (IST). Eligibility for every window comes from the registration sheet. */
const TEMPLATE: { kind: Kind; start: string; end: string }[] = [
  { kind: 'breakfast', start: '08:00', end: '10:00' },
  { kind: 'conference', start: '09:00', end: '18:00' },
  { kind: 'quiz', start: '09:00', end: '18:00' },
  { kind: 'lunch', start: '12:30', end: '14:30' },
  { kind: 'high_tea', start: '16:00', end: '17:30' },
];

const windows = new Hono<AppEnv>();

windows.post('/days', async (c) => {
  const b = await readJson(c.req);
  const date = str(b.date, 10);
  if (!DATE_RE.test(date)) throw new HttpError(400, 'Date must look like 2026-12-10.');
  const label = str(b.label, 60) || fmtDay(date);
  try {
    const row = await c.env.DB.prepare('INSERT INTO event_days (date, label) VALUES (?1, ?2) RETURNING id, date, label')
      .bind(date, label)
      .first();
    return c.json<Day>(toDay(row!));
  } catch (e) {
    if (isUniqueError(e)) throw new HttpError(409, 'That day already exists.');
    throw e;
  }
});

windows.put('/days/:id', async (c) => {
  const id = idParam(c.req.param('id'));
  const label = str((await readJson(c.req)).label, 60);
  if (!label) throw new HttpError(400, 'Give the day a label.');
  const row = await c.env.DB.prepare('UPDATE event_days SET label = ?2 WHERE id = ?1 RETURNING id, date, label').bind(id, label).first();
  if (!row) throw new HttpError(404, 'Day not found.');
  return c.json<Day>(toDay(row));
});

windows.delete('/days/:id', async (c) => {
  const id = idParam(c.req.param('id'));
  const db = c.env.DB;
  const unused = 'NOT EXISTS (SELECT 1 FROM checkins WHERE checkpoint_id IN (SELECT id FROM checkpoints WHERE day_id = ?1))';
  const [check] = await db.batch([
    db.prepare(
      `SELECT (SELECT COUNT(*) FROM event_days WHERE id = ?1) AS found,
              EXISTS (SELECT 1 FROM checkins WHERE checkpoint_id IN (SELECT id FROM checkpoints WHERE day_id = ?1)) AS used`,
    ).bind(id),
    db.prepare(`DELETE FROM scans WHERE checkpoint_id IN (SELECT id FROM checkpoints WHERE day_id = ?1) AND ${unused}`).bind(id),
    db.prepare(`DELETE FROM checkpoints WHERE day_id = ?1 AND ${unused}`).bind(id),
    db.prepare(`DELETE FROM event_days WHERE id = ?1 AND ${unused}`).bind(id),
  ]);
  const r = check.results[0] as { found: number; used: number };
  if (!r.found) throw new HttpError(404, 'Day not found.');
  if (r.used) throw new HttpError(409, 'People have checked in on this day, so it cannot be deleted.');
  return c.json({ ok: true });
});

windows.post('/days/:id/template', async (c) => {
  const id = idParam(c.req.param('id'));
  const db = c.env.DB;
  const day = await db.prepare('SELECT date FROM event_days WHERE id = ?1').bind(id).first<{ date: string }>();
  if (!day) throw new HttpError(404, 'Day not found.');
  const now = Date.now();
  // Optional { kinds: [...] } picks which default windows to add; the default is all of them.
  const b = await readJson(c.req);
  let kinds: Kind[] = TEMPLATE.map((t) => t.kind);
  if (Array.isArray(b.kinds)) {
    kinds = b.kinds.filter(isKind);
    if (!kinds.length) throw new HttpError(400, 'Pick at least one window to add.');
  }
  // Kinds that already have a window on this day are left alone.
  const res = await db.batch(
    TEMPLATE.filter((t) => kinds.includes(t.kind)).map((t) =>
      db.prepare(
        `INSERT INTO checkpoints (day_id, kind, label, start_at, end_at, everyone_eligible, updated_at)
         SELECT ?1, ?2, ?3, ?4, ?5, 0, ?6
         WHERE NOT EXISTS (SELECT 1 FROM checkpoints WHERE day_id = ?1 AND kind = ?2)
         RETURNING ${CP_COLS}`,
      ).bind(id, t.kind, KIND_LABEL[t.kind], istToUtc(day.date, t.start), istToUtc(day.date, t.end), now),
    ),
  );
  const checkpoints = res
    .flatMap((r) => r.results as unknown as CheckpointDbRow[])
    .map(toCheckpoint)
    .sort((a, b) => a.start - b.start || a.id - b.id);
  return c.json({ checkpoints });
});

interface ParsedInput {
  dayId: number; kind: Kind; label: string; startTime: string; endTime: string; everyone: boolean;
  forKind: Kind | null; forCol: string | null; forVal: string | null; tagline: string | null;
}

function parseInput(b: Record<string, unknown>): ParsedInput {
  const dayId = Number(b.dayId);
  if (!Number.isSafeInteger(dayId) || dayId <= 0) throw new HttpError(400, 'Pick a day.');
  if (!isKind(b.kind)) throw new HttpError(400, 'Pick what this window is for.');
  const startTime = str(b.startTime, 5);
  const endTime = str(b.endTime, 5);
  if (!HHMM_RE.test(startTime) || !HHMM_RE.test(endTime)) throw new HttpError(400, 'Times must look like 12:30.');
  if (endTime <= startTime) throw new HttpError(400, 'The window must end after it starts.');
  const everyone = b.everyone === true;
  const forKind = !everyone && isKind(b.forKind) && b.forKind !== b.kind ? b.forKind : null;
  const forCol = everyone ? '' : str(b.forCol, 200);
  const forVal = everyone ? '' : str(b.forVal, 500);
  const cat = forCol && forVal;
  // Pasted lines often come in quotes; the pass adds its own.
  const tagline = str(b.tagline, 300).replace(/\s+/g, ' ').replace(/^["“”'‘’\s]+|["“”'‘’\s]+$/g, '') || null;
  return {
    dayId, kind: b.kind, label: str(b.label, 60) || KIND_LABEL[b.kind], startTime, endTime, everyone, forKind,
    forCol: cat ? forCol : null, forVal: cat ? forVal : null, tagline,
  };
}

async function dayDate(db: D1Database, dayId: number): Promise<string> {
  const day = await db.prepare('SELECT date FROM event_days WHERE id = ?1').bind(dayId).first<{ date: string }>();
  if (!day) throw new HttpError(400, 'That day does not exist.');
  return day.date;
}

windows.post('/checkpoints', async (c) => {
  const db = c.env.DB;
  const p = parseInput(await readJson(c.req));
  const date = await dayDate(db, p.dayId);
  const row = await db.prepare(
    `INSERT INTO checkpoints (day_id, kind, label, start_at, end_at, everyone_eligible, for_kind, for_col, for_val, tagline, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11) RETURNING ${CP_COLS}`,
  ).bind(
    p.dayId, p.kind, p.label, istToUtc(date, p.startTime), istToUtc(date, p.endTime), p.everyone ? 1 : 0, p.forKind, p.forCol, p.forVal, p.tagline,
    Date.now(),
  )
    .first<CheckpointDbRow>();
  if (p.forCol) await db.prepare(FOR_COUNT_SQL).run();
  return c.json<Checkpoint>(toCheckpoint(row!));
});

windows.put('/checkpoints/:id', async (c) => {
  const id = idParam(c.req.param('id'));
  const db = c.env.DB;
  const p = parseInput(await readJson(c.req));
  const date = await dayDate(db, p.dayId);
  // Scans read the window fresh every time, so this applies to the very next scan.
  const row = await db.prepare(
    `UPDATE checkpoints SET day_id = ?2, kind = ?3, label = ?4, start_at = ?5, end_at = ?6, everyone_eligible = ?7, for_kind = ?8,
       for_col = ?9, for_val = ?10, tagline = ?11, updated_at = ?12
     WHERE id = ?1 RETURNING ${CP_COLS}`,
  ).bind(
    id, p.dayId, p.kind, p.label, istToUtc(date, p.startTime), istToUtc(date, p.endTime), p.everyone ? 1 : 0, p.forKind, p.forCol, p.forVal, p.tagline,
    Date.now(),
  )
    .first<CheckpointDbRow>();
  if (!row) throw new HttpError(404, 'Window not found.');
  if (p.forCol) await db.prepare(FOR_COUNT_SQL).run();
  return c.json<Checkpoint>(toCheckpoint(row));
});

windows.delete('/checkpoints/:id', async (c) => {
  const id = idParam(c.req.param('id'));
  const db = c.env.DB;
  const unused = 'NOT EXISTS (SELECT 1 FROM checkins WHERE checkpoint_id = ?1)';
  const [check] = await db.batch([
    db.prepare(
      `SELECT (SELECT COUNT(*) FROM checkpoints WHERE id = ?1) AS found, EXISTS (SELECT 1 FROM checkins WHERE checkpoint_id = ?1) AS used`,
    ).bind(id),
    db.prepare(`DELETE FROM scans WHERE checkpoint_id = ?1 AND ${unused}`).bind(id),
    db.prepare(`DELETE FROM checkpoints WHERE id = ?1 AND ${unused}`).bind(id),
  ]);
  const r = check.results[0] as { found: number; used: number };
  if (!r.found) throw new HttpError(404, 'Window not found.');
  if (r.used) throw new HttpError(409, 'People have checked in here, so this window cannot be deleted.');
  return c.json({ ok: true });
});

export default windows;

// Event days and their check-in windows (checkpoints).

import { Hono } from 'hono';
import type { AppEnv } from '../env';
import type { Checkpoint, Day } from '../../shared/api';
import { KIND_LABEL, fmtDay, fmtTime, istToUtc, isKind, windowOrder, type Kind } from '../../shared/core';
import { NEW_POSITION_SQL, WINDOW_NAME_SQL, idParam, isUniqueError, logChange, readJson, str, toCheckpoint, toDay, type CheckpointDbRow } from '../db';
import { HttpError } from '../util';
import { FOR_COUNT_SQL } from './upload';

const DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const CP_COLS = 'id, day_id, kind, label, start_at, end_at, everyone_eligible, for_kind, for_col, for_val, tagline, position';

/** Default windows for a new day (IST). Eligibility for every window comes from the registration sheet. */
const TEMPLATE: { kind: Kind; start: string; end: string }[] = [
  { kind: 'breakfast', start: '08:00', end: '10:00' },
  { kind: 'morning_tea', start: '11:00', end: '11:30' },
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
    await logChange(c.env.DB, c.get('user').username, `Added day ${label} (${fmtDay(date)})`);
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
  const db = c.env.DB;
  const [old, upd] = await db.batch([
    db.prepare('SELECT label FROM event_days WHERE id = ?1').bind(id),
    db.prepare('UPDATE event_days SET label = ?2 WHERE id = ?1 RETURNING id, date, label').bind(id, label),
  ]);
  const row = upd.results[0] as Record<string, unknown> | undefined;
  if (!row) throw new HttpError(404, 'Day not found.');
  const was = (old.results[0] as { label: string }).label;
  if (was !== label) await logChange(db, c.get('user').username, `Renamed day ${was} to ${label}`);
  return c.json<Day>(toDay(row));
});

windows.delete('/days/:id', async (c) => {
  const id = idParam(c.req.param('id'));
  const db = c.env.DB;
  const unused = 'NOT EXISTS (SELECT 1 FROM checkins WHERE checkpoint_id IN (SELECT id FROM checkpoints WHERE day_id = ?1))';
  const [check] = await db.batch([
    db.prepare(
      `SELECT (SELECT COUNT(*) FROM event_days WHERE id = ?1) AS found, (SELECT label FROM event_days WHERE id = ?1) AS name,
              EXISTS (SELECT 1 FROM checkins WHERE checkpoint_id IN (SELECT id FROM checkpoints WHERE day_id = ?1)) AS used`,
    ).bind(id),
    db.prepare(`DELETE FROM scans WHERE checkpoint_id IN (SELECT id FROM checkpoints WHERE day_id = ?1) AND ${unused}`).bind(id),
    db.prepare(`DELETE FROM checkpoints WHERE day_id = ?1 AND ${unused}`).bind(id),
    db.prepare(`DELETE FROM event_days WHERE id = ?1 AND ${unused}`).bind(id),
  ]);
  const r = check.results[0] as { found: number; used: number; name: string };
  if (!r.found) throw new HttpError(404, 'Day not found.');
  if (r.used) throw new HttpError(409, 'People have checked in on this day, so it cannot be deleted.');
  await logChange(db, c.get('user').username, `Deleted day ${r.name} and its windows`);
  return c.json({ ok: true });
});

/**
 * The order to show a day's windows in (Windows page, Overview, the scanner's and desk's counter
 * lists), as dragged on the Windows page. ids: every window of the day, first to last.
 */
windows.put('/days/:id/order', async (c) => {
  const id = idParam(c.req.param('id'));
  const ids = (await readJson(c.req)).ids;
  if (!Array.isArray(ids) || !ids.every((x) => Number.isSafeInteger(x) && x > 0) || new Set(ids).size !== ids.length) {
    throw new HttpError(400, 'Send the windows in their new order.');
  }
  const db = c.env.DB;
  const { results } = await db.prepare('SELECT w.id, w.label, d.label AS day FROM checkpoints w JOIN event_days d ON d.id = w.day_id WHERE w.day_id = ?1')
    .bind(id)
    .all<{ id: number; label: string; day: string }>();
  if (!results.length) throw new HttpError(404, 'That day has no windows.');
  const have = new Set(results.map((r) => r.id));
  if (ids.length !== have.size || !ids.every((x: number) => have.has(x))) {
    throw new HttpError(409, 'The windows changed since this page loaded. Reload it and try again.');
  }
  // updated_at stays: the order is not a change to who may check in, so desks need not re-pull people.
  await db.prepare('UPDATE checkpoints SET position = j.key + 1 FROM json_each(?2) j WHERE checkpoints.id = j.value AND checkpoints.day_id = ?1')
    .bind(id, JSON.stringify(ids))
    .run();
  const name = new Map(results.map((r) => [r.id, r.label]));
  await logChange(db, c.get('user').username, `${results[0].day}: windows put in this order: ${ids.map((x: number) => name.get(x)).join(', ')}`);
  return c.json({ ok: true });
});

windows.post('/days/:id/template', async (c) => {
  const id = idParam(c.req.param('id'));
  const db = c.env.DB;
  const day = await db.prepare('SELECT date, label FROM event_days WHERE id = ?1').bind(id).first<{ date: string; label: string }>();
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
        `INSERT INTO checkpoints (day_id, kind, label, start_at, end_at, everyone_eligible, updated_at, position)
         SELECT ?1, ?2, ?3, ?4, ?5, 0, ?6, ${NEW_POSITION_SQL('?1')}
         WHERE NOT EXISTS (SELECT 1 FROM checkpoints WHERE day_id = ?1 AND kind = ?2)
         RETURNING ${CP_COLS}`,
      ).bind(id, t.kind, KIND_LABEL[t.kind], istToUtc(day.date, t.start), istToUtc(day.date, t.end), now),
    ),
  );
  const checkpoints = res
    .flatMap((r) => r.results as unknown as CheckpointDbRow[])
    .map(toCheckpoint)
    .sort(windowOrder);
  if (checkpoints.length) {
    await logChange(db, c.get('user').username, `Added windows to ${day.label}: ${checkpoints.map((w) => `${w.label} ${fmtTime(w.start)}–${fmtTime(w.end)}`).join(', ')}`);
  }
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

async function dayOf(db: D1Database, dayId: number): Promise<{ date: string; label: string }> {
  const day = await db.prepare('SELECT date, label FROM event_days WHERE id = ?1').bind(dayId).first<{ date: string; label: string }>();
  if (!day) throw new HttpError(400, 'That day does not exist.');
  return day;
}

/** Who a window lets in, in words: "everyone", "Quiz registrants", "Senior". */
function whoText(kind: string, everyone: boolean, forKind: string | null, forVal: string | null): string {
  if (everyone) return 'everyone';
  if (forVal) return forVal;
  const k = isKind(forKind) ? forKind : isKind(kind) ? kind : null;
  return k ? `${KIND_LABEL[k]} registrants` : 'registrants';
}

type OldWindow = CheckpointDbRow & { day_label: string };

/** "Lunch (Conference day): ends 13:30 (was 14:00)", or null when nothing changed. */
function describeEdit(old: OldWindow, p: ParsedInput, dayLabel: string): string | null {
  const kindName = (k: string) => (isKind(k) ? KIND_LABEL[k] : k);
  const parts: string[] = [];
  if (old.kind !== p.kind) parts.push(`now for ${kindName(p.kind)} (was ${kindName(old.kind)})`);
  if (old.label !== p.label) parts.push(`renamed to ${p.label}`);
  if (old.day_id !== p.dayId) parts.push(`moved to ${dayLabel}`);
  if (fmtTime(old.start_at) !== p.startTime) parts.push(`starts ${p.startTime} (was ${fmtTime(old.start_at)})`);
  if (fmtTime(old.end_at) !== p.endTime) parts.push(`ends ${p.endTime} (was ${fmtTime(old.end_at)})`);
  const was = whoText(old.kind, !!old.everyone_eligible, old.for_kind, old.for_val ?? null);
  const now = whoText(p.kind, p.everyone, p.forKind, p.forVal);
  if (was !== now) parts.push(`who can check in: ${now} (was ${was})`);
  if ((old.tagline ?? '') !== (p.tagline ?? '')) parts.push(!old.tagline ? 'tag line added' : !p.tagline ? 'tag line removed' : 'tag line changed');
  return parts.length ? `${old.label} (${old.day_label}): ${parts.join('; ')}` : null;
}

windows.post('/checkpoints', async (c) => {
  const db = c.env.DB;
  const p = parseInput(await readJson(c.req));
  const { date, label: dayLabel } = await dayOf(db, p.dayId);
  const row = await db.prepare(
    `INSERT INTO checkpoints (day_id, kind, label, start_at, end_at, everyone_eligible, for_kind, for_col, for_val, tagline, updated_at, position)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ${NEW_POSITION_SQL('?1')}) RETURNING ${CP_COLS}`,
  ).bind(
    p.dayId, p.kind, p.label, istToUtc(date, p.startTime), istToUtc(date, p.endTime), p.everyone ? 1 : 0, p.forKind, p.forCol, p.forVal, p.tagline,
    Date.now(),
  )
    .first<CheckpointDbRow>();
  if (p.forCol) await db.prepare(FOR_COUNT_SQL).run();
  await logChange(
    db,
    c.get('user').username,
    `Added window ${p.label} (${dayLabel}), ${p.startTime}–${p.endTime}, for ${whoText(p.kind, p.everyone, p.forKind, p.forVal)}`,
  );
  return c.json<Checkpoint>(toCheckpoint(row!));
});

windows.put('/checkpoints/:id', async (c) => {
  const id = idParam(c.req.param('id'));
  const db = c.env.DB;
  const p = parseInput(await readJson(c.req));
  const { date, label: dayLabel } = await dayOf(db, p.dayId);
  const old = await db.prepare(
    `SELECT w.${CP_COLS.split(', ').join(', w.')}, d.label AS day_label FROM checkpoints w JOIN event_days d ON d.id = w.day_id WHERE w.id = ?1`,
  ).bind(id).first<OldWindow>();
  // Scans read the window fresh every time, so this applies to the very next scan.
  const row = await db.prepare(
    `UPDATE checkpoints SET day_id = ?2, kind = ?3, label = ?4, start_at = ?5, end_at = ?6, everyone_eligible = ?7, for_kind = ?8,
       for_col = ?9, for_val = ?10, tagline = ?11, updated_at = ?12,
       position = CASE WHEN day_id = ?2 THEN position ELSE ${NEW_POSITION_SQL('?2')} END
     WHERE id = ?1 RETURNING ${CP_COLS}`,
  ).bind(
    id, p.dayId, p.kind, p.label, istToUtc(date, p.startTime), istToUtc(date, p.endTime), p.everyone ? 1 : 0, p.forKind, p.forCol, p.forVal, p.tagline,
    Date.now(),
  )
    .first<CheckpointDbRow>();
  if (!row || !old) throw new HttpError(404, 'Window not found.');
  if (p.forCol) await db.prepare(FOR_COUNT_SQL).run();
  const what = describeEdit(old, p, dayLabel);
  if (what) await logChange(db, c.get('user').username, what);
  return c.json<Checkpoint>(toCheckpoint(row));
});

windows.delete('/checkpoints/:id', async (c) => {
  const id = idParam(c.req.param('id'));
  const db = c.env.DB;
  const unused = 'NOT EXISTS (SELECT 1 FROM checkins WHERE checkpoint_id = ?1)';
  const [check] = await db.batch([
    db.prepare(
      `SELECT (SELECT COUNT(*) FROM checkpoints WHERE id = ?1) AS found, ${WINDOW_NAME_SQL('?1')} AS name,
              EXISTS (SELECT 1 FROM checkins WHERE checkpoint_id = ?1) AS used`,
    ).bind(id),
    db.prepare(`DELETE FROM scans WHERE checkpoint_id = ?1 AND ${unused}`).bind(id),
    db.prepare(`DELETE FROM checkpoints WHERE id = ?1 AND ${unused}`).bind(id),
  ]);
  const r = check.results[0] as { found: number; used: number; name: string };
  if (!r.found) throw new HttpError(404, 'Window not found.');
  if (r.used) throw new HttpError(409, 'People have checked in here, so this window cannot be deleted.');
  await logChange(db, c.get('user').username, `Deleted window ${r.name}`);
  return c.json({ ok: true });
});

export default windows;

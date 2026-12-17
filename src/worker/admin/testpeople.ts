// Test passes: practice people for demos and volunteer training. They check in like anyone else,
// but every count, the pass emails, the exports and the sheet import leave them out (is_test = 1).

import { Hono } from 'hono';
import type { AppEnv } from '../env';
import type { CheckinTag, TestPerson } from '../../shared/api';
import { KIND_BIT, KINDS, fmtDay, fmtTime, isKind, utcToIst } from '../../shared/core';
import { T, WINDOW_NAME_SQL, idParam, logChange, readJson, str } from '../db';
import { passUrl } from '../pass';
import { HttpError, newToken } from '../util';

const MAX_TEST = 20;
const ALL_BITS = KINDS.reduce((m, k) => m | KIND_BIT[k], 0);
const KIND_TABLE = `(VALUES ${KINDS.map((k) => `('${k}', ${KIND_BIT[k]})`).join(', ')})`;

const testPeople = new Hono<AppEnv>();

async function list(db: D1Database, url: string): Promise<TestPerson[]> {
  const [people, cks, att] = await db.batch([
    db.prepare('SELECT id, name, reg_mask, token FROM attendees WHERE is_test = 1 ORDER BY id'),
    db.prepare(
      `SELECT c.attendee_id AS a, d.label AS day, d.date, p.kind, p.label, ${T('c')} AS t
       FROM checkins c JOIN attendees x ON x.id = c.attendee_id AND x.is_test = 1
       JOIN checkpoints p ON p.id = c.checkpoint_id AND p.deleted_at IS NULL JOIN event_days d ON d.id = p.day_id
       WHERE c.status = 'ok' ORDER BY d.date, p.position, p.start_at, p.id`,
    ),
    db.prepare('SELECT s.attendee_id AS a, COUNT(*) AS n FROM scans s JOIN attendees x ON x.id = s.attendee_id AND x.is_test = 1 GROUP BY s.attendee_id'),
  ]);
  const tags = new Map<number, CheckinTag[]>();
  for (const r of cks.results as { a: number; day: string; date: string; kind: string; label: string; t: number }[]) {
    if (!isKind(r.kind)) continue;
    tags.set(r.a, [...(tags.get(r.a) ?? []), { day: r.day?.trim() || r.date, kind: r.kind, label: r.label, at: r.t }]);
  }
  const attempts = new Map((att.results as { a: number; n: number }[]).map((r) => [r.a, r.n]));
  return (people.results as { id: number; name: string; reg_mask: number; token: string }[]).map((p) => ({
    id: p.id,
    name: p.name,
    regs: p.reg_mask,
    passUrl: passUrl(url, p.token),
    checkins: tags.get(p.id) ?? [],
    attempts: attempts.get(p.id) ?? 0,
  }));
}

testPeople.get('/test-people', async (c) => {
  c.header('cache-control', 'no-store');
  return c.json({ people: await list(c.env.DB, c.req.url) });
});

testPeople.post('/test-people', async (c) => {
  const b = await readJson(c.req);
  const name = str(b.name, 80).replace(/\s+/g, ' ');
  if (!name) throw new HttpError(400, 'Give the test pass a name.');
  const regs = typeof b.regs === 'number' && Number.isFinite(b.regs) ? Math.trunc(b.regs) & ALL_BITS : 0;
  if (!regs) throw new HttpError(400, 'Pick at least one event.');
  const db = c.env.DB;
  const count = await db.prepare('SELECT COUNT(*) AS n FROM attendees WHERE is_test = 1').first<{ n: number }>();
  if ((count?.n ?? 0) >= MAX_TEST) throw new HttpError(400, `There are already ${MAX_TEST} test passes. Delete one first.`);
  const token = newToken();
  const now = Date.now();
  const [ins] = await db.batch([
    db.prepare(
      `INSERT INTO attendees (match_key, email, name, institution, token, reg_mask, raw_json, is_test, created_at)
       VALUES (?1, '', ?2, 'Test pass', ?3, ?4, '{}', 1, ?5) RETURNING id`,
    ).bind(`test\n${token}`, name, token, regs, now),
    db.prepare(
      `INSERT INTO eligibility (attendee_id, kind, day)
       SELECT a.id, k.column1, 0 FROM attendees a, ${KIND_TABLE} k WHERE a.token = ?1 AND (a.reg_mask & k.column2) != 0`,
    ).bind(token),
  ]);
  const id = (ins.results[0] as { id: number }).id;
  const person = (await list(db, c.req.url)).find((p) => p.id === id)!;
  await logChange(db, c.get('user').username, `Added test pass ${name}`);
  return c.json({ person });
});

/**
 * Clears what a test pass did: its check-ins are undone (so offline laptops pick that up on their
 * next sync) and its turned-away scans are deleted. The pass page shows a clean slate again.
 */
testPeople.post('/test-people/reset', async (c) => {
  const b = await readJson(c.req);
  const one = b.id === undefined || b.id === null ? null : Number(b.id);
  if (one !== null && (!Number.isSafeInteger(one) || one <= 0)) throw new HttpError(400, 'Bad id.');
  const db = c.env.DB;
  const now = Date.now();
  const who = one === null ? 'SELECT id FROM attendees WHERE is_test = 1' : 'SELECT id FROM attendees WHERE is_test = 1 AND id = ?1';
  const bind = (s: D1PreparedStatement) => (one === null ? s : s.bind(one));
  const res = await db.batch([
    bind(db.prepare(`SELECT COUNT(*) AS n, MAX(name) AS name FROM attendees WHERE id IN (${who})`)),
    bind(db.prepare(
      `UPDATE checkins SET status = 'undone', note = 'Test pass reset', changed_by = ${c.get('user').id}, updated_at = ${now}
       WHERE status != 'undone' AND attendee_id IN (${who})`,
    )),
    bind(db.prepare(`DELETE FROM scans WHERE attendee_id IN (${who})`)),
    bind(db.prepare(`UPDATE attendees SET first_checkin_at = NULL, last_scan = NULL, scan_v = scan_v + 1 WHERE id IN (${who})`)),
  ]);
  const { n, name } = res[0].results[0] as { n: number; name: string | null };
  if (one !== null && !n) throw new HttpError(404, 'Test pass not found.');
  await logChange(db, c.get('user').username, one !== null ? `Reset test pass ${name}` : `Reset all test passes (${n})`);
  return c.json({ reset: n });
});

testPeople.delete('/test-people/:id', async (c) => {
  const id = idParam(c.req.param('id'));
  const db = c.env.DB;
  // Children first, so no foreign-key cascade has to look anything up.
  const res = await db.batch([
    db.prepare('SELECT name FROM attendees WHERE id = ?1 AND is_test = 1').bind(id),
    ...['email_batch_items', 'scans', 'checkins', 'eligibility'].map((t) =>
      db.prepare(`DELETE FROM ${t} WHERE attendee_id = ?1 AND (SELECT is_test FROM attendees WHERE id = ?1) = 1`).bind(id),
    ),
    db.prepare('DELETE FROM attendees WHERE id = ?1 AND is_test = 1').bind(id),
  ]);
  if (!res[5].meta.changes) throw new HttpError(404, 'Test pass not found.');
  await logChange(db, c.get('user').username, `Deleted test pass ${(res[0].results[0] as { name: string }).name}`);
  return c.json({ ok: true });
});

/** The practice clock: while set, test passes are checked as if it were that time. null turns it off. */
testPeople.put('/practice', async (c) => {
  const b = await readJson(c.req);
  const at = typeof b.at === 'number' && Number.isFinite(b.at) && b.at > 0 ? Math.trunc(b.at) : null;
  // Which window it was set to: two windows can share a time (Breakfast and registration).
  const cp = at && Number.isSafeInteger(b.cp) && (b.cp as number) > 0 ? (b.cp as number) : null;
  const db = c.env.DB;
  const set = "INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value";
  const [named] = await db.batch([
    db.prepare(`SELECT ${WINDOW_NAME_SQL('?1')} AS name`).bind(cp ?? 0),
    db.prepare(set).bind('practice_at', String(at ?? 0)),
    db.prepare(set).bind('practice_cp', String(cp ?? 0)),
    db.prepare(set).bind('practice_set', String(at ? Date.now() : 0)), // it turns itself off at midnight
    // Offline laptops fetch the test passes again on their next sync, so they surely know which
    // people the practice clock is for (a laptop that downloaded before may not have been told).
    db.prepare('UPDATE attendees SET updated_at = ?1 WHERE is_test = 1').bind(Date.now()),
  ]);
  const window = (named.results[0] as { name: string | null }).name;
  await logChange(
    db,
    c.get('user').username,
    at ? `Practice clock on: test passes are checked as if it were ${fmtDay(utcToIst(at).date)}, ${fmtTime(at)}${window ? ` (during ${window})` : ''}` : 'Practice clock off',
  );
  return c.json({ at, cp });
});

export default testPeople;

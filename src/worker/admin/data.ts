// CSV exports, purge, and settings.

import { Hono } from 'hono';
import type { AppEnv } from '../env';
import type { Change, ChangesPage, Settings } from '../../shared/api';
import { KIND_BIT, KIND_LABEL, KINDS, regCode } from '../../shared/core';
import { T, idParam, logChange, readJson, str } from '../db';
import { passUrl } from '../pass';
import { HttpError, csvResponse, isoIst, toCsv } from '../util';
import { requireSuper } from '../auth';

const data = new Hono<AppEnv>();

// ---------- The export, with choices (Data page) ----------

/** What the Data page's export asked for; see the doc in api.ts (GET /api/admin/export.csv). */
interface ExportAsk {
  layout: 'person' | 'log';
  days: number[] | null; // null: every day
  who: 'all' | 'in' | 'out'; // person: everyone, only those who checked in (at the chosen days), only those who did not
  cols: Set<string>; // person: times, count, contact, type
  include: Set<string>; // log: ok, away, dup, undone
  test: boolean;
  cancelled: boolean;
  deleted: boolean;
}

function exportAsk(url: string): ExportAsk {
  const sp = new URL(url).searchParams;
  const list = (k: string) => new Set((sp.get(k) ?? '').split(',').map((x) => x.trim()).filter(Boolean));
  const days = (sp.get('days') ?? '').split(',').map(Number).filter((n) => Number.isSafeInteger(n) && n > 0);
  const who = sp.get('who');
  return {
    layout: sp.get('layout') === 'log' ? 'log' : 'person',
    days: sp.has('days') ? days : null,
    who: who === 'in' || who === 'out' ? who : 'all',
    cols: list('cols'),
    include: sp.has('include') ? list('include') : new Set(['ok']),
    test: sp.get('test') === '1',
    cancelled: sp.get('cancelled') === '1',
    deleted: sp.get('deleted') === '1',
  };
}

const RESULT_TEXT: Record<string, string> = {
  ok: 'checked in',
  duplicate_flagged: 'checked in twice (two desks)',
  undone: 'check-in undone',
  duplicate: 'already checked in',
  not_eligible: 'turned away: not registered for it',
  no_window: 'turned away: window not open',
};

async function buildExport(db: D1Database, ask: ExportAsk): Promise<{ name: string; header: string[]; rows: unknown[][] }> {
  // The windows asked for: live ones (or deleted too), on the chosen days.
  const winWhere = [
    ask.deleted ? '1' : 'p.deleted_at IS NULL AND d.deleted_at IS NULL',
    ask.days ? 'd.id IN (SELECT value FROM json_each(?1))' : '1',
  ].join(' AND ');
  const people = `(${ask.test ? '1' : 'a.is_test = 0'}) AND (${ask.cancelled ? '1' : 'a.cancelled_at IS NULL'})`;
  const daysJson = JSON.stringify(ask.days ?? []);

  if (ask.layout === 'log') {
    const want = (k: string) => ask.include.has(k);
    const ckStatus = [want('ok') ? "'ok'" : '', want('dup') ? "'duplicate_flagged'" : '', want('undone') ? "'undone'" : ''].filter(Boolean);
    const scanResult = [want('away') ? "'not_eligible', 'no_window'" : '', want('dup') ? "'duplicate'" : ''].filter(Boolean);
    const joins = (t: string) => `JOIN attendees a ON a.id = ${t}.attendee_id JOIN checkpoints p ON p.id = ${t}.checkpoint_id
      JOIN event_days d ON d.id = p.day_id LEFT JOIN admins ad ON ad.id = ${t}.admin_id`;
    const parts: string[] = [];
    if (ckStatus.length) {
      parts.push(`SELECT ${T('c')} AS at, d.label AS day, d.date, p.label, p.kind, a.id AS aid, a.name, a.email, c.status AS result, c.source, c.device_id,
                   ad.username, c.note, c.id FROM checkins c ${joins('c')} WHERE c.status IN (${ckStatus.join(', ')}) AND ${people} AND ${winWhere}`);
    }
    if (scanResult.length) {
      parts.push(`SELECT s.at, d.label, d.date, p.label, p.kind, a.id, a.name, a.email, s.result, s.source, s.device_id, ad.username, NULL, s.id
                   FROM scans s ${joins('s')} WHERE s.result IN (${scanResult.join(', ')}) AND ${people} AND ${winWhere}`);
    }
    const header = ['time', 'day', 'window', 'event', 'code', 'name', 'email', 'result', 'how', 'device', 'by', 'note', 'id'];
    if (!parts.length) return { name: 'pravesh-checkins.csv', header, rows: [] };
    const stmt = db.prepare(`${parts.join(' UNION ALL ')} ORDER BY at`);
    const { results } = await (ask.days ? stmt.bind(daysJson) : stmt).all<Record<string, unknown>>();
    const rows = results.map((r) => [
      isoIst(r.at as number), (r.day as string)?.trim() || r.date, r.label, KIND_LABEL[r.kind as keyof typeof KIND_LABEL] ?? r.kind,
      regCode(r.aid as number), r.name, r.email, RESULT_TEXT[r.result as string] ?? r.result,
      r.source === 'manual' ? 'help desk' : 'scanner', r.device_id, r.username, r.note, r.id,
    ]);
    return { name: 'pravesh-checkins.csv', header, rows };
  }

  // One row per person.
  const winSql = `SELECT p.id, p.label, d.label AS day, d.date FROM checkpoints p JOIN event_days d ON d.id = p.day_id WHERE ${winWhere}
    ORDER BY d.date, p.position, p.start_at, p.id`;
  const [ppl, cps] = await db.batch([
    db.prepare(
      `SELECT a.id, a.name, a.email, a.phone, a.institution, a.reg_mask, a.added_by, a.cancelled_at, a.is_test FROM attendees a
       WHERE ${people} ORDER BY a.institution COLLATE NOCASE, a.name COLLATE NOCASE, a.id`,
    ),
    ask.days ? db.prepare(winSql).bind(daysJson) : db.prepare(winSql),
  ]);
  const windows = cps.results as { id: number; label: string; day: string; date: string }[];
  const cks = await db
    .prepare(`SELECT c.attendee_id AS a, c.checkpoint_id AS p, ${T('c')} AS t FROM checkins c WHERE c.status = 'ok' AND c.checkpoint_id IN (SELECT value FROM json_each(?1))`)
    .bind(JSON.stringify(windows.map((w) => w.id)))
    .all<{ a: number; p: number; t: number }>();
  const at = new Map<string, number>();
  for (const r of cks.results) at.set(`${r.a}:${r.p}`, r.t);
  const col = (k: string) => ask.cols.has(k);
  const header = [
    'code', 'name',
    ...(col('contact') ? ['college', 'email', 'phone'] : []),
    ...(col('type') ? ['registered_for', 'added'] : []),
    ...(col('times') ? windows.map((w) => `${w.day?.trim() || w.date}: ${w.label}`) : []),
    ...(col('count') ? ['windows_attended'] : []),
    ...(ask.cancelled ? ['cancelled'] : []),
    ...(ask.test ? ['test_pass'] : []),
  ];
  const rows: unknown[][] = [];
  for (const r of ppl.results as Record<string, unknown>[]) {
    const times = windows.map((w) => at.get(`${r.id}:${w.id}`));
    const came = times.filter(Boolean).length;
    if ((ask.who === 'in' && !came) || (ask.who === 'out' && came)) continue;
    rows.push([
      regCode(r.id as number), r.name,
      ...(col('contact') ? [r.institution, r.email, r.phone] : []),
      ...(col('type') ? [KINDS.filter((k) => (r.reg_mask as number) & KIND_BIT[k]).map((k) => KIND_LABEL[k]).join(', '), r.added_by !== null ? 'by hand' : 'sheet'] : []),
      ...(col('times') ? times.map((t) => (t ? isoIst(t).slice(11, 16) : '')) : []),
      ...(col('count') ? [came] : []),
      ...(ask.cancelled ? [r.cancelled_at ? 'yes' : ''] : []),
      ...(ask.test ? [r.is_test ? 'yes' : ''] : []),
    ]);
  }
  return { name: ask.who === 'all' && !col('times') ? 'pravesh-registrations.csv' : 'pravesh-attendance.csv', header, rows };
}

/** The Data page's export: one row per person or per check-in, with the chosen days, people and records. ?count=1: just how many rows. */
data.get('/export.csv', async (c) => {
  const out = await buildExport(c.env.DB, exportAsk(c.req.url));
  if (c.req.query('count') === '1') {
    c.header('cache-control', 'no-store');
    return c.json({ rows: out.rows.length });
  }
  return csvResponse(out.name, toCsv(out.header, out.rows));
});

data.get('/export/registrations.csv', async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT a.id, a.name, a.email, a.phone, a.institution, a.reg_mask, a.token, a.emailed_at, a.first_checkin_at, a.created_at, u.filename,
            a.added_by, ab.username AS added_by_name, a.cancelled_at
     FROM attendees a LEFT JOIN uploads u ON u.id = a.upload_id LEFT JOIN admins ab ON ab.id = a.added_by
     WHERE a.is_test = 0 ORDER BY a.name COLLATE NOCASE, a.id`,
  ).all<Record<string, unknown>>();
  const header = ['id', 'name', 'email', 'phone', 'institution', ...KINDS, 'pass_url', 'emailed_at', 'first_checkin_at', 'imported_at', 'upload_file', 'added', 'added_by', 'cancelled_at'];
  const rows = results.map((r) => [
    r.id, r.name, r.email, r.phone, r.institution,
    ...KINDS.map((k) => ((r.reg_mask as number) & KIND_BIT[k] ? 'yes' : '')),
    passUrl(c.req.url, r.token as string),
    isoIst(r.emailed_at as number | null), isoIst(r.first_checkin_at as number | null), isoIst(r.created_at as number), r.filename,
    r.added_by !== null ? 'by hand' : 'sheet', r.added_by_name ?? '', isoIst(r.cancelled_at as number | null),
  ]);
  return csvResponse('pravesh-registrations.csv', toCsv(header, rows));
});

data.get('/export/checkins.csv', async (c) => {
  const joins = (t: string) => `JOIN attendees a ON a.id = ${t}.attendee_id
    LEFT JOIN checkpoints p ON p.id = ${t}.checkpoint_id LEFT JOIN event_days d ON d.id = p.day_id
    LEFT JOIN admins ad ON ad.id = ${t}.admin_id`;
  const { results } = await c.env.DB.prepare(
    `SELECT ${T('c')} AS at, d.date, p.label, p.kind, a.name, a.email, 'checkin' AS type, c.status AS result, c.source, c.device_id,
            ad.username, c.note, c.id
     FROM checkins c ${joins('c')} WHERE a.is_test = 0
     UNION ALL
     SELECT s.at, d.date, p.label, p.kind, a.name, a.email, 'attempt', s.result, s.source, s.device_id, ad.username, NULL, s.id
     FROM scans s ${joins('s')} WHERE a.is_test = 0
     ORDER BY at`,
  ).all<Record<string, unknown>>();
  const header = ['time', 'day', 'window', 'kind', 'name', 'email', 'type', 'result', 'source', 'device', 'admin', 'note', 'id'];
  const rows = results.map((r) => [
    isoIst(r.at as number), r.date, r.label, r.kind, r.name, r.email, r.type, r.result, r.source, r.device_id, r.username, r.note, r.id,
  ]);
  return csvResponse('pravesh-checkins.csv', toCsv(header, rows));
});

/**
 * Attendance, for certificates and records: one row per person, one column per window with the
 * time they checked in there, and how many windows they came to. Cancelled people are left out.
 */
data.get('/export/attendance.csv', async (c) => {
  const db = c.env.DB;
  const [people, cps, cks] = await db.batch([
    db.prepare(
      `SELECT id, name, email, phone, institution, reg_mask, added_by FROM attendees
       WHERE is_test = 0 AND cancelled_at IS NULL ORDER BY institution COLLATE NOCASE, name COLLATE NOCASE, id`,
    ),
    db.prepare('SELECT p.id, p.label, d.label AS day, d.date FROM checkpoints p JOIN event_days d ON d.id = p.day_id WHERE p.deleted_at IS NULL ORDER BY d.date, p.position, p.start_at, p.id'),
    db.prepare(`SELECT c.attendee_id AS a, c.checkpoint_id AS p, ${T('c')} AS t FROM checkins c WHERE c.status = 'ok'`),
  ]);
  const windows = cps.results as { id: number; label: string; day: string; date: string }[];
  const at = new Map<string, number>();
  for (const r of cks.results as { a: number; p: number; t: number }[]) at.set(`${r.a}:${r.p}`, r.t);
  const header = [
    'code', 'name', 'college', 'email', 'phone', 'registered_for',
    ...windows.map((w) => `${w.day?.trim() || w.date}: ${w.label}`), 'windows_attended', 'added',
  ];
  const rows = (people.results as Record<string, unknown>[]).map((r) => {
    const times = windows.map((w) => at.get(`${r.id}:${w.id}`));
    return [
      regCode(r.id as number), r.name, r.institution, r.email, r.phone,
      KINDS.filter((k) => (r.reg_mask as number) & KIND_BIT[k]).map((k) => KIND_LABEL[k]).join(', '),
      ...times.map((t) => (t ? isoIst(t).slice(11, 16) : '')),
      times.filter(Boolean).length,
      r.added_by !== null ? 'by hand' : 'sheet',
    ];
  });
  return csvResponse('pravesh-attendance.csv', toCsv(header, rows));
});

/** Deletes all personal data. Accounts, days and windows stay. */
data.post('/purge', async (c) => {
  requireSuper(c);
  if ((await readJson(c.req)).confirm !== 'DELETE') throw new HttpError(400, 'Type DELETE to confirm.');
  const db = c.env.DB;
  // Children first, so no foreign-key cascade has to look anything up.
  await db.batch([
    // changes too: its lines name people (added by hand, cancelled).
    ...['email_batch_items', 'email_batches', 'scans', 'checkins', 'eligibility', 'attendees', 'uploads', 'changes'].map((t) => db.prepare(`DELETE FROM ${t}`)),
    db.prepare('UPDATE checkpoints SET ok_count = 0'),
    db.prepare("UPDATE meta SET value = '0' WHERE key IN ('attendees_total', 'attendees_emailed', 'people_checked_in')"),
    db.prepare("UPDATE meta SET value = '{}' WHERE key IN ('reg_counts', 'elig_counts')"),
    // A new copy of the data: desk laptops and phones drop what they kept and download afresh.
    db.prepare("INSERT INTO meta (key, value) VALUES ('data_epoch', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(crypto.randomUUID()),
  ]);
  await logChange(db, c.get('user').username, 'Deleted all registration data (people, check-ins, uploads, emails)');
  return c.json({ ok: true });
});

data.get('/settings', async (c) => {
  const row = await c.env.DB.prepare("SELECT value FROM meta WHERE key = 'event_name'").first<{ value: string }>();
  return c.json<Settings>({ eventName: row?.value ?? '' });
});

data.put('/settings', async (c) => {
  const eventName = str((await readJson(c.req)).eventName, 80);
  if (!eventName) throw new HttpError(400, 'Event name cannot be empty.');
  const db = c.env.DB;
  const [old] = await db.batch([
    db.prepare("SELECT value FROM meta WHERE key = 'event_name'"),
    db.prepare("INSERT INTO meta (key, value) VALUES ('event_name', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(eventName),
  ]);
  const was = (old.results[0] as { value: string } | undefined)?.value ?? '';
  if (was !== eventName) await logChange(db, c.get('user').username, `Event name: ${eventName}${was ? ` (was ${was})` : ''}`);
  return c.json<Settings>({ eventName });
});

/** The Changes list: who changed which setting, newest first. */
data.get('/changes', async (c) => {
  const before = c.req.query('before');
  const PAGE = 50;
  const { results } = await c.env.DB.prepare(
    `SELECT id, at, who, what FROM changes ${before ? 'WHERE id < ?1' : ''} ORDER BY id DESC LIMIT ${PAGE + 1}`,
  )
    .bind(...(before ? [idParam(before)] : []))
    .all<{ id: number; at: number; who: string; what: string }>();
  c.header('cache-control', 'no-store');
  const changes: Change[] = results.slice(0, PAGE).map((r) => ({ id: r.id, at: r.at, by: r.who, what: r.what }));
  return c.json<ChangesPage>({ changes, more: results.length > PAGE });
});

export default data;

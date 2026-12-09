// Registrants list and detail, undo, and flagged duplicates.

import { Hono } from 'hono';
import type { AppEnv } from '../env';
import type {
  CheckinTag, ColumnMapping, DuplicateItem, HistoryItem, RegistrantDetail, RegistrantFacets, RegistrantPage, RegistrantStatus, RegistrantSummary,
} from '../../shared/api';
import { KIND_BIT, idFromCode, isKind } from '../../shared/core';
import { T, idParam, parseJson, str } from '../db';
import { passUrl } from '../pass';
import { REAL } from '../checkin';
import { HttpError, clampInt } from '../util';

const PAGE_SIZE = 50;
const MAX_VALUES = 40; // a sheet column with more different values is not a category
const CHECKIN_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const enc = new TextEncoder();

/** A %term% LIKE pattern; D1 caps patterns at 50 bytes, so long terms are cut. */
function likePattern(q: string): string {
  let term = q;
  for (;;) {
    const p = `%${term.replace(/[\\%_]/g, (ch) => '\\' + ch)}%`;
    if (enc.encode(p).length <= 50) return p;
    term = term.slice(0, -1);
  }
}

const toSummary = (r: Record<string, unknown>, checkins: CheckinTag[] = []): RegistrantSummary => ({
  id: r.id as number,
  name: r.name as string,
  email: r.email as string,
  institution: (r.institution as string | null) ?? null,
  regs: r.reg_mask as number,
  checkedIn: r.first_checkin_at !== null,
  emailed: r.emailed_at !== null,
  checkins,
});

/** What each person on a page checked in for. One indexed read for at most a page of people. */
async function checkinsFor(db: D1Database, rows: Record<string, unknown>[]): Promise<Map<number, CheckinTag[]>> {
  const out = new Map<number, CheckinTag[]>();
  const ids = rows.filter((r) => r.first_checkin_at !== null).map((r) => r.id as number);
  if (!ids.length) return out;
  const { results } = await db
    .prepare(
      `SELECT c.attendee_id AS a, d.label AS day, d.date, p.kind, p.label, ${T('c')} AS t
       FROM checkins c JOIN checkpoints p ON p.id = c.checkpoint_id JOIN event_days d ON d.id = p.day_id
       WHERE c.status = 'ok' AND c.attendee_id IN (SELECT value FROM json_each(?1))
       ORDER BY d.date, p.start_at, p.id`,
    )
    .bind(JSON.stringify(ids))
    .all<{ a: number; day: string; date: string; kind: string; label: string; t: number }>();
  for (const r of results) {
    if (!isKind(r.kind)) continue;
    const list = out.get(r.a) ?? [];
    list.push({ day: r.day?.trim() || r.date, kind: r.kind, label: r.label, at: r.t });
    out.set(r.a, list);
  }
  return out;
}

const people = new Hono<AppEnv>();

const STATUS_SQL: Record<RegistrantStatus, string> = {
  in: 'a.first_checkin_at IS NOT NULL',
  out: 'a.first_checkin_at IS NULL',
  no_email: "a.email = ''",
  not_emailed: "a.emailed_at IS NULL AND a.email != ''",
};
const MAX_FILTERS = 6;

people.get('/registrants', async (c) => {
  const db = c.env.DB;
  const q = (c.req.query('q') ?? '').trim().replace(/\s+/g, ' ');
  const event = c.req.query('event');
  const college = (c.req.query('college') ?? '').trim().slice(0, 200);
  const status = c.req.query('status') ?? '';
  const page = clampInt(c.req.query('page'), 1, 100_000, 1);
  const offset = (page - 1) * PAGE_SIZE;
  const cols = 'a.id, a.name, a.email, a.institution, a.reg_mask, a.first_checkin_at, a.emailed_at';
  // Page clause; `n` is the number of the LIMIT parameter.
  const order = (n: number) => `ORDER BY a.name COLLATE NOCASE, a.id LIMIT ?${n} OFFSET ?${n + 1}`;
  const byEvent = isKind(event) ? `(a.reg_mask & ${KIND_BIT[event]}) != 0` : '';
  // Sheet columns: f.Batch=IV BPT
  const sheetFilters = [...new URL(c.req.url).searchParams]
    .filter(([k, v]) => k.startsWith('f.') && k.length > 2 && v !== '')
    .slice(0, MAX_FILTERS)
    .map(([k, v]) => [k.slice(2, 202), v.slice(0, 500)] as const);

  let rows: Record<string, unknown>[];
  let total: number;
  if (!q && !college && !(status in STATUS_SQL) && !sheetFilters.length) {
    // Walks the name index for one page; the total comes from the counters.
    const [meta, res] = await db.batch([
      db.prepare("SELECT key, value FROM meta WHERE key IN ('attendees_total', 'reg_counts')"),
      db.prepare(`SELECT ${cols} FROM attendees a WHERE a.is_test = 0 ${byEvent ? 'AND ' + byEvent : ''} ${order(1)}`)
        .bind(PAGE_SIZE, offset),
    ]);
    const m = Object.fromEntries((meta.results as { key: string; value: string }[]).map((r) => [r.key, r.value]));
    rows = res.results as Record<string, unknown>[];
    total = isKind(event)
      ? Number(parseJson<Record<string, number>>(m.reg_counts, {})[event]) || 0
      : Number(m.attendees_total) || 0;
  } else {
    // A search or filter reads the whole (small) table once; the window function gives the total in the same pass.
    // A registration code ("0123", "#123") also matches that person's id.
    const where = ['a.is_test = 0'];
    const params: unknown[] = [];
    const param = (v: unknown) => {
      params.push(v);
      return `?${params.length}`;
    };
    if (q) {
      const like = param(likePattern(q));
      where.push(`(a.name LIKE ${like} ESCAPE '\\' OR a.email LIKE ${like} ESCAPE '\\' OR a.id = ${idFromCode(q) ?? 0})`);
    }
    if (byEvent) where.push(byEvent);
    if (college) where.push(`a.institution = ${param(college)}`);
    if (status in STATUS_SQL) where.push(STATUS_SQL[status as RegistrantStatus]);
    for (const [col, val] of sheetFilters) {
      where.push(`EXISTS (SELECT 1 FROM json_each(a.raw_json) j WHERE j.key = ${param(col)} AND j.value = ${param(val)})`);
    }
    const cond = `WHERE ${where.join(' AND ')}`;
    const n = params.length;
    rows = (await db.prepare(`SELECT ${cols}, COUNT(*) OVER () AS total FROM attendees a ${cond} ${order(n + 1)}`)
      .bind(...params, PAGE_SIZE, offset).all()).results as Record<string, unknown>[];
    if (rows.length) total = rows[0].total as number;
    else if (page === 1) total = 0;
    else total = (await db.prepare(`SELECT COUNT(*) AS n FROM attendees a ${cond}`).bind(...params).first<{ n: number }>())?.n ?? 0;
  }
  const checkins = await checkinsFor(db, rows);
  c.header('cache-control', 'no-store');
  return c.json<RegistrantPage>({ page, pageSize: PAGE_SIZE, total, rows: rows.map((r) => toSummary(r, checkins.get(r.id as number))) });
});

/** "Send again": clears emailed, so the mailer sheet picks them up on its next run (or the next CSV export has them). */
people.post('/registrants/:id/resend', async (c) => {
  const id = idParam(c.req.param('id'));
  const db = c.env.DB;
  const [, upd] = await db.batch([
    db.prepare(
      `UPDATE meta SET value = MAX(CAST(value AS INTEGER) - (SELECT COUNT(*) FROM attendees WHERE id = ?1 AND emailed_at IS NOT NULL), 0)
       WHERE key = 'attendees_emailed'`,
    ).bind(id),
    db.prepare('UPDATE attendees SET emailed_at = NULL, emailed_via = NULL, mail_round = mail_round + 1 WHERE id = ?1').bind(id),
  ]);
  if (!upd.meta.changes) throw new HttpError(404, 'Registrant not found.');
  return c.json({ ok: true });
});

/**
 * What the list can be narrowed by: the colleges, and the sheet's columns with a few repeating values
 * (Registration Type, Quiz Category, Batch). Name, email, phone and college columns are left out.
 */
people.get('/registrants/facets', async (c) => {
  const db = c.env.DB;
  const [colleges, values, sample, map] = await db.batch([
    db.prepare(
      `SELECT institution AS value, COUNT(*) AS n FROM attendees
       WHERE is_test = 0 AND institution IS NOT NULL AND institution != '' GROUP BY institution ORDER BY institution COLLATE NOCASE`,
    ),
    db.prepare(
      `WITH v AS (SELECT j.key AS k, j.value AS v, COUNT(*) AS n FROM attendees a, json_each(a.raw_json) j
                  WHERE a.is_test = 0 AND j.type = 'text' AND j.value != '' GROUP BY j.key, j.value),
            keep AS (SELECT k FROM v GROUP BY k HAVING COUNT(*) BETWEEN 2 AND ${MAX_VALUES} AND MAX(n) > 1)
       SELECT v.k, v.v, v.n FROM v JOIN keep USING (k) ORDER BY v.k, v.v COLLATE NOCASE`,
    ),
    db.prepare('SELECT raw_json FROM attendees WHERE is_test = 0 ORDER BY id LIMIT 1'),
    db.prepare('SELECT mapping_json FROM column_mappings WHERE id = 1'),
  ]);
  const mapping = parseJson<ColumnMapping | null>((map.results[0] as { mapping_json?: string } | undefined)?.mapping_json, null);
  const skip = new Set((['name', 'email', 'phone', 'institution'] as const).map((k) => mapping?.fields?.[k]?.column).filter(Boolean));
  const byCol = new Map<string, { value: string; n: number }[]>();
  for (const r of values.results as { k: string; v: string; n: number }[]) {
    if (skip.has(r.k)) continue;
    byCol.set(r.k, [...(byCol.get(r.k) ?? []), { value: r.v, n: r.n }]);
  }
  // In the sheet's column order.
  const order = Object.keys(parseJson<Record<string, unknown>>((sample.results[0] as { raw_json?: string } | undefined)?.raw_json, {}));
  const rank = (k: string) => (order.indexOf(k) + 1 || 1e6);
  c.header('cache-control', 'no-store');
  return c.json<RegistrantFacets>({
    colleges: colleges.results as RegistrantFacets['colleges'],
    categories: [...byCol].sort((x, y) => rank(x[0]) - rank(y[0])).map(([column, vals]) => ({ column, values: vals })),
  });
});

people.get('/registrants/:id', async (c) => {
  const id = idParam(c.req.param('id'));
  const db = c.env.DB;
  const [att, elig, chk, scans] = await db.batch([
    db.prepare(
      `SELECT a.id, a.name, a.email, a.phone, a.institution, a.reg_mask, a.token, a.raw_json, a.emailed_at, a.emailed_via, a.created_at,
              a.upload_id, u.filename, u.created_at AS upload_at
       FROM attendees a LEFT JOIN uploads u ON u.id = a.upload_id WHERE a.id = ?1`,
    ).bind(id),
    db.prepare('SELECT kind, day FROM eligibility WHERE attendee_id = ?1').bind(id),
    db.prepare(
      `SELECT c.id, c.checkpoint_id, p.label, d.date, c.source, c.device_id, ad.username, c.status, c.note, ch.username AS changer, ${T('c')} AS at
       FROM checkins c
       LEFT JOIN checkpoints p ON p.id = c.checkpoint_id LEFT JOIN event_days d ON d.id = p.day_id
       LEFT JOIN admins ad ON ad.id = c.admin_id LEFT JOIN admins ch ON ch.id = c.changed_by
       WHERE c.attendee_id = ?1`,
    ).bind(id),
    db.prepare(
      `SELECT s.id, s.checkpoint_id, p.label, d.date, s.source, s.device_id, ad.username, s.result, s.at
       FROM scans s
       LEFT JOIN checkpoints p ON p.id = s.checkpoint_id LEFT JOIN event_days d ON d.id = p.day_id
       LEFT JOIN admins ad ON ad.id = s.admin_id
       WHERE s.attendee_id = ?1`,
    ).bind(id),
  ]);
  const a = att.results[0] as Record<string, unknown> | undefined;
  if (!a) throw new HttpError(404, 'Registrant not found.');

  const history: HistoryItem[] = [];
  const common = (r: Record<string, unknown>) => ({
    id: r.id as string,
    at: r.at as number,
    checkpointId: r.checkpoint_id as number,
    label: (r.label as string | null) ?? '',
    date: (r.date as string | null) ?? '',
    source: (r.source === 'manual' ? 'manual' : 'scan') as 'manual' | 'scan',
    device: (r.device_id as string | null) ?? null,
    by: (r.username as string | null) ?? null,
  });
  for (const r of chk.results as Record<string, unknown>[]) {
    const status = r.status as 'ok' | 'duplicate_flagged' | 'undone';
    let note = (r.note as string | null) ?? null;
    if (status === 'undone' && r.changer) note = note ? `${note} (undone by ${r.changer})` : `Undone by ${r.changer}`;
    history.push({ ...common(r), type: 'checkin', result: status, note });
  }
  for (const r of scans.results as Record<string, unknown>[]) {
    history.push({ ...common(r), type: 'scan', result: r.result as 'duplicate' | 'not_eligible' | 'no_window' });
  }
  history.sort((x, y) => y.at - x.at);

  const token = a.token as string;
  c.header('cache-control', 'no-store');
  return c.json<RegistrantDetail>({
    id: a.id as number,
    name: a.name as string,
    email: a.email as string,
    phone: (a.phone as string | null) ?? null,
    institution: (a.institution as string | null) ?? null,
    regs: a.reg_mask as number,
    eligibility: (elig.results as { kind: string; day: number }[])
      .filter((e) => isKind(e.kind))
      .map((e) => ({ kind: e.kind as RegistrantDetail['eligibility'][number]['kind'], day: e.day })),
    token,
    passUrl: passUrl(c.req.url, token),
    raw: parseJson<Record<string, string>>(a.raw_json, {}),
    emailedAt: (a.emailed_at as number | null) ?? null,
    emailedVia: a.emailed_via === 'mailer' || a.emailed_via === 'csv' ? a.emailed_via : null,
    createdAt: a.created_at as number,
    upload: a.upload_id && a.filename !== null
      ? { id: a.upload_id as number, filename: a.filename as string, createdAt: a.upload_at as number }
      : null,
    history,
  });
});

people.post('/checkins/:id/undo', async (c) => {
  const id = c.req.param('id');
  if (!CHECKIN_ID_RE.test(id)) throw new HttpError(404, 'Check-in not found.');
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);
  const reason = str(body?.reason, 200) || null;
  const db = c.env.DB;
  const user = c.get('user');
  const now = Date.now();
  const row = await db.prepare('SELECT attendee_id, checkpoint_id, status FROM checkins WHERE id = ?1')
    .bind(id)
    .first<{ attendee_id: number; checkpoint_id: number; status: string }>();
  if (!row) throw new HttpError(404, 'Check-in not found.');
  if (row.status === 'undone') return c.json({ ok: true });

  const mark = db.prepare(
    `UPDATE checkins SET status = 'undone', changed_by = ?2, note = ?3, updated_at = ?4 WHERE id = ?1 AND status = ?5`,
  ).bind(id, user.id, reason, now, row.status);
  if (row.status !== 'ok') {
    await mark.run();
    return c.json({ ok: true });
  }
  // Counters first, each guarded on the row still being the winner, then the status change.
  const stillOk = 'EXISTS (SELECT 1 FROM checkins WHERE id = ?1 AND status = \'ok\')';
  await db.batch([
    db.prepare(`UPDATE checkpoints SET ok_count = MAX(ok_count - 1, 0) WHERE id = ?2 AND ${stillOk} AND ${REAL('?3')}`)
      .bind(id, row.checkpoint_id, row.attendee_id),
    db.prepare(
      `UPDATE meta SET value = MAX(CAST(value AS INTEGER) - 1, 0)
       WHERE key = 'people_checked_in' AND ${stillOk} AND ${REAL('?2')}
         AND NOT EXISTS (SELECT 1 FROM checkins WHERE attendee_id = ?2 AND status = 'ok' AND id != ?1)`,
    ).bind(id, row.attendee_id),
    db.prepare(
      `UPDATE attendees SET first_checkin_at =
         (SELECT MIN(${T('c')}) FROM checkins c WHERE c.attendee_id = ?2 AND c.status = 'ok' AND c.id != ?1)
       WHERE id = ?2 AND ${stillOk}`,
    ).bind(id, row.attendee_id),
    mark,
  ]);
  return c.json({ ok: true });
});

people.get('/duplicates', async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT c.id, c.attendee_id, a.name, c.checkpoint_id, p.label, ${T('c')} AS at, c.source, c.device_id, ad.username, c.reviewed_at,
            w.id AS w_id, ${T('w')} AS w_at, w.source AS w_source, w.device_id AS w_device, wa.username AS w_by
     FROM checkins c
     JOIN attendees a ON a.id = c.attendee_id
     LEFT JOIN checkpoints p ON p.id = c.checkpoint_id
     LEFT JOIN admins ad ON ad.id = c.admin_id
     LEFT JOIN checkins w ON w.attendee_id = c.attendee_id AND w.checkpoint_id = c.checkpoint_id AND w.status = 'ok'
     LEFT JOIN admins wa ON wa.id = w.admin_id
     WHERE c.status = 'duplicate_flagged'
     ORDER BY c.reviewed_at IS NOT NULL, c.server_time DESC
     LIMIT 500`,
  ).all();
  const items: DuplicateItem[] = (results as Record<string, unknown>[]).map((r) => ({
    id: r.id as string,
    at: r.at as number,
    source: r.source === 'manual' ? 'manual' : 'scan',
    device: (r.device_id as string | null) ?? null,
    by: (r.username as string | null) ?? null,
    attendeeId: r.attendee_id as number,
    name: r.name as string,
    checkpointId: r.checkpoint_id as number,
    label: (r.label as string | null) ?? '',
    winner: r.w_id
      ? {
          id: r.w_id as string,
          at: r.w_at as number,
          source: r.w_source === 'manual' ? 'manual' : 'scan',
          device: (r.w_device as string | null) ?? null,
          by: (r.w_by as string | null) ?? null,
        }
      : null,
    reviewedAt: (r.reviewed_at as number | null) ?? null,
  }));
  c.header('cache-control', 'no-store');
  return c.json({ items });
});

people.post('/checkins/:id/review', async (c) => {
  const id = c.req.param('id');
  if (!CHECKIN_ID_RE.test(id)) throw new HttpError(404, 'Check-in not found.');
  const res = await c.env.DB.prepare(
    `UPDATE checkins SET reviewed_at = COALESCE(reviewed_at, ?2), changed_by = ?3 WHERE id = ?1 AND status = 'duplicate_flagged'`,
  ).bind(id, Date.now(), c.get('user').id).run();
  if (!res.meta.changes) throw new HttpError(404, 'No flagged duplicate with that id.');
  return c.json({ ok: true });
});

export default people;

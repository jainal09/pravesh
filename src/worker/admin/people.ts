// Registrants list and detail, undo, and flagged duplicates.

import { Hono } from 'hono';
import type { AppEnv } from '../env';
import type {
  AddedPerson, CheckinTag, ColumnMapping, DuplicateItem, HistoryItem, PersonMatch, RegistrantDetail, RegistrantFacets, RegistrantPage,
  RegistrantStatus, RegistrantSummary,
} from '../../shared/api';
import {
  KINDS, KIND_BIT, KIND_LABEL, clipRaw, fixEmail, idFromCode, isKind, isRegistrantSort, nameKey, personKey, phoneKey, regCode, type RegistrantSort,
} from '../../shared/core';
import { T, WINDOW_NAME_SQL, idParam, logChange, parseJson, readJson, str } from '../db';
import { passUrl } from '../pass';
import { REAL } from '../checkin';
import { HttpError, clampInt, csvResponse, isoIst, newToken, toCsv } from '../util';
import { HELD, SHEET_FIELDS, countStatements, fieldsOf, recordEdit, type SheetFields } from './upload';

const PAGE_SIZE = 50;
const ALL_BITS = KINDS.reduce((m, k) => m | KIND_BIT[k], 0);
const KIND_TABLE = `(VALUES ${KINDS.map((k) => `('${k}', ${KIND_BIT[k]})`).join(', ')})`;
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
  byHand: r.added_by !== null && r.added_by !== undefined,
  cancelled: r.cancelled_at !== null && r.cancelled_at !== undefined,
  regs: r.reg_mask as number,
  checkedIn: r.first_checkin_at !== null,
  emailed: r.emailed_at !== null,
  passGiven: r.pass_given_at !== null && r.pass_given_at !== undefined,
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
       FROM checkins c JOIN checkpoints p ON p.id = c.checkpoint_id AND p.deleted_at IS NULL JOIN event_days d ON d.id = p.day_id
       WHERE c.status = 'ok' AND c.attendee_id IN (SELECT value FROM json_each(?1))
       ORDER BY d.date, p.position, p.start_at, p.id`,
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
  cancelled: 'a.cancelled_at IS NOT NULL',
  held: HELD(),
  queued: "a.emailed_at IS NULL AND a.email != '' AND a.mail_hold = 0",
};
const MAX_FILTERS = 6;
const EVENT_COUNT = KINDS.map((k) => `((a.reg_mask & ${KIND_BIT[k]}) != 0)`).join(' + ');
/** Sort keys; ties always fall back to the name. Empty emails and colleges stay last either way. */
const SORT_SQL: Record<RegistrantSort, (dir: string) => string> = {
  name: (d) => `a.name COLLATE NOCASE ${d}`,
  email: (d) => `a.email = '', a.email COLLATE NOCASE ${d}`,
  college: (d) => `COALESCE(a.institution, '') = '', a.institution COLLATE NOCASE ${d}`,
  registered: (d) => `(a.reg_mask & ${KIND_BIT.quiz}) != 0 ${d}, ${EVENT_COUNT} ${d}`,
  emailed: (d) => `a.emailed_at ${d}`, // NULL (not yet) first when ascending
  checked_in: (d) => `a.first_checkin_at ${d}`,
};
const LIST_COLS = 'a.id, a.name, a.email, a.phone, a.institution, a.reg_mask, a.first_checkin_at, a.emailed_at, a.added_by, a.cancelled_at, a.pass_given_at';

/**
 * The registrants list filters as SQL (see RegistrantPage in api.ts), shared by the list and its CSV.
 * `simple` means only the event filter (or none) is set, so the list can walk the name index.
 */
function listFilter(url: string) {
  const sp = new URL(url).searchParams;
  const q = (sp.get('q') ?? '').trim().replace(/\s+/g, ' ');
  const event = sp.get('event');
  const college = (sp.get('college') ?? '').trim().slice(0, 200);
  const status = sp.get('status') ?? '';
  const source = sp.get('source');
  const at = Number(sp.get('at'));
  // Sheet columns: f.Batch=IV BPT
  const sheet = [...sp]
    .filter(([k, v]) => k.startsWith('f.') && k.length > 2 && v !== '')
    .slice(0, MAX_FILTERS)
    .map(([k, v]) => [k.slice(2, 202), v.slice(0, 500)] as const);

  const where = ['a.is_test = 0'];
  const params: unknown[] = [];
  const param = (v: unknown) => {
    params.push(v);
    return `?${params.length}`;
  };
  // Cancelled people only show when asked for.
  where.push(status === 'cancelled' ? 'a.cancelled_at IS NOT NULL' : 'a.cancelled_at IS NULL');
  if (isKind(event)) where.push(`(a.reg_mask & ${KIND_BIT[event]}) != 0`);
  const simple = !q && !college && !(status in STATUS_SQL) && !sheet.length && source !== 'sheet' && source !== 'hand' && !(at > 0);
  if (q) {
    // A registration code ("0123", "#123") also matches that person's id.
    const like = param(likePattern(q));
    where.push(`(a.name LIKE ${like} ESCAPE '\\' OR a.email LIKE ${like} ESCAPE '\\' OR a.id = ${idFromCode(q) ?? 0})`);
  }
  if (college) where.push(`a.institution = ${param(college)}`);
  if (status in STATUS_SQL && status !== 'cancelled') where.push(STATUS_SQL[status as RegistrantStatus]);
  if (source === 'hand') where.push('a.added_by IS NOT NULL');
  if (source === 'sheet') where.push('a.added_by IS NULL');
  if (Number.isSafeInteger(at) && at > 0) {
    where.push(`EXISTS (SELECT 1 FROM checkins c WHERE c.attendee_id = a.id AND c.checkpoint_id = ${param(at)} AND c.status = 'ok')`);
  }
  for (const [col, val] of sheet) {
    where.push(`EXISTS (SELECT 1 FROM json_each(a.raw_json) j WHERE j.key = ${param(col)} AND j.value = ${param(val)})`);
  }
  const sort = sp.get('sort') ?? '';
  const key = sort.replace(/^-/, '');
  const order = isRegistrantSort(key) ? `ORDER BY ${SORT_SQL[key](sort.startsWith('-') ? 'DESC' : 'ASC')}, a.name COLLATE NOCASE, a.id` : 'ORDER BY a.name COLLATE NOCASE, a.id';
  return { cond: `WHERE ${where.join(' AND ')}`, order, params, simple, event: isKind(event) ? event : null, at: at > 0 ? at : null };
}

people.get('/registrants', async (c) => {
  const db = c.env.DB;
  const page = clampInt(c.req.query('page'), 1, 100_000, 1);
  const offset = (page - 1) * PAGE_SIZE;
  const f = listFilter(c.req.url);
  // Page clause; `n` is the number of the LIMIT parameter.
  const order = (n: number) => `${f.order} LIMIT ?${n} OFFSET ?${n + 1}`;

  let rows: Record<string, unknown>[];
  let total: number;
  if (f.simple) {
    // Sorted by name this walks the name index for one page; the total comes from the counters.
    const [meta, res] = await db.batch([
      db.prepare("SELECT key, value FROM meta WHERE key IN ('attendees_total', 'reg_counts')"),
      db.prepare(`SELECT ${LIST_COLS} FROM attendees a ${f.cond} ${order(1)}`).bind(PAGE_SIZE, offset),
    ]);
    const m = Object.fromEntries((meta.results as { key: string; value: string }[]).map((r) => [r.key, r.value]));
    rows = res.results as Record<string, unknown>[];
    total = f.event ? Number(parseJson<Record<string, number>>(m.reg_counts, {})[f.event]) || 0 : Number(m.attendees_total) || 0;
  } else {
    // A search or filter reads the whole (small) table once; the window function gives the total in the same pass.
    const n = f.params.length;
    rows = (await db.prepare(`SELECT ${LIST_COLS}, COUNT(*) OVER () AS total FROM attendees a ${f.cond} ${order(n + 1)}`)
      .bind(...f.params, PAGE_SIZE, offset).all()).results as Record<string, unknown>[];
    if (rows.length) total = rows[0].total as number;
    else if (page === 1) total = 0;
    else total = (await db.prepare(`SELECT COUNT(*) AS n FROM attendees a ${f.cond}`).bind(...f.params).first<{ n: number }>())?.n ?? 0;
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
    // An explicit "send it again": straight into the mailer's queue, no Send new emails needed.
    db.prepare('UPDATE attendees SET emailed_at = NULL, emailed_via = NULL, mail_round = mail_round + 1, mail_hold = 0 WHERE id = ?1').bind(id),
  ]);
  if (!upd.meta.changes) throw new HttpError(404, 'Registrant not found.');
  return c.json({ ok: true });
});

/**
 * Edit someone's details and registrations. A new email address clears "emailed" and waits for
 * "Send new emails". For people from the sheet, the sheet's value of each edited field is kept
 * (sheet_json), so a re-upload of an unchanged sheet does not undo the edit.
 */
people.put('/registrants/:id', async (c) => {
  const id = idParam(c.req.param('id'));
  const b = await readJson(c.req);
  const name = str(b.name, 200).replace(/\s+/g, ' ');
  if (!nameKey(name)) throw new HttpError(400, 'Give their name.');
  const typed = str(b.email, 254);
  const email = fixEmail(typed).email;
  if (typed && !email) throw new HttpError(400, 'That email address does not look right. Leave it empty if they have none.');
  const regs = typeof b.regs === 'number' && Number.isFinite(b.regs) ? Math.trunc(b.regs) & ALL_BITS : 0;
  if (!regs) throw new HttpError(400, 'Pick at least one event.');
  const next: SheetFields = { email, name, phone: str(b.phone, 50), institution: str(b.institution, 200), regs };
  const db = c.env.DB;
  const cur = await db
    .prepare('SELECT email, name, phone, institution, reg_mask, sheet_json, added_by FROM attendees WHERE id = ?1 AND is_test = 0')
    .bind(id)
    .first<{ email: string; name: string; phone: string | null; institution: string | null; reg_mask: number; sheet_json: string | null; added_by: number | null }>();
  if (!cur) throw new HttpError(404, 'Registrant not found.');
  const before = fieldsOf(cur);
  const changed = SHEET_FIELDS.filter((f) => next[f] !== before[f]);
  if (!changed.length) return c.json({ ok: true, emailChanged: false, held: false });

  const key = personKey(email, name, next.phone || null);
  const other = await db.prepare('SELECT id, name FROM attendees WHERE match_key = ?1 AND id != ?2').bind(key, id).first<{ id: number; name: string }>();
  if (other) throw new HttpError(409, `${other.name} (code ${regCode(other.id)}) already has this name and email.`);
  const base = cur.added_by === null ? recordEdit(before, parseJson<Partial<SheetFields>>(cur.sheet_json, {}), next) : {};
  const emailChanged = email !== cur.email;
  const kinds = KINDS.filter((k) => regs & KIND_BIT[k]);
  await db.batch([
    // updated_at: offline laptops pick the change up on their next sync.
    db.prepare(
      `UPDATE attendees SET match_key = ?2, email = ?3, name = ?4, phone = ?5, institution = ?6, reg_mask = ?7, sheet_json = ?8, updated_at = ?9,
         emailed_at = CASE WHEN ?10 THEN NULL ELSE emailed_at END,
         emailed_via = CASE WHEN ?10 THEN NULL ELSE emailed_via END,
         mail_round = mail_round + (?10 AND emailed_at IS NOT NULL),
         mail_hold = CASE WHEN ?10 THEN 1 ELSE mail_hold END
       WHERE id = ?1`,
    ).bind(id, key, email, name, next.phone || null, next.institution || null, regs, Object.keys(base).length ? JSON.stringify(base) : null, Date.now(), emailChanged ? 1 : 0),
    db.prepare('DELETE FROM eligibility WHERE attendee_id = ?1 AND day = 0 AND kind NOT IN (SELECT value FROM json_each(?2))').bind(id, JSON.stringify(kinds)),
    db.prepare(`INSERT OR IGNORE INTO eligibility (attendee_id, kind, day) SELECT ?1, value, 0 FROM json_each(?2)`).bind(id, JSON.stringify(kinds)),
    ...countStatements(db),
  ]);
  const label: Record<(typeof SHEET_FIELDS)[number], string> = { email: 'email', name: 'name', phone: 'phone', institution: 'college', regs: 'events' };
  const what = changed.map((f) => {
    if (f !== 'regs') return `${label[f]} ${before[f] || 'none'} → ${next[f] || 'none'}`;
    const add = KINDS.filter((k) => regs & KIND_BIT[k] && !(before.regs & KIND_BIT[k])).map((k) => `+ ${KIND_LABEL[k]}`);
    const del = KINDS.filter((k) => before.regs & KIND_BIT[k] && !(regs & KIND_BIT[k])).map((k) => `− ${KIND_LABEL[k]}`);
    return `events ${[...add, ...del].join(', ')}`;
  });
  await logChange(db, c.get('user').username, `Edited ${name} (code ${regCode(id)}): ${what.join('; ')}`);
  return c.json({ ok: true, emailChanged, held: emailChanged && email !== '' });
});

/** Someone without a usable email got their pass another way (or, given: false, undo that). */
people.post('/registrants/:id/pass-given', async (c) => {
  const id = idParam(c.req.param('id'));
  const given = (await readJson(c.req)).given !== false;
  const row = await c.env.DB.prepare(
    `UPDATE attendees SET pass_given_at = CASE WHEN ?2 THEN ?3 END, pass_given_by = CASE WHEN ?2 THEN ?4 END
     WHERE id = ?1 AND is_test = 0 RETURNING name`,
  ).bind(id, given ? 1 : 0, Date.now(), c.get('user').id).first<{ name: string }>();
  if (!row) throw new HttpError(404, 'Registrant not found.');
  await logChange(
    c.env.DB,
    c.get('user').username,
    given ? `Marked ${row.name}'s pass as given another way (no usable email)` : `Took back "pass given another way" for ${row.name}`,
  );
  return c.json({ ok: true });
});

/** The list as shown on the Registrants page, with the same filters, every page at once. */
people.get('/registrants.csv', async (c) => {
  const f = listFilter(c.req.url);
  const db = c.env.DB;
  // With a window filter, also when they checked in there.
  const at = f.at
    ? `, (SELECT ${T('c')} FROM checkins c WHERE c.attendee_id = a.id AND c.checkpoint_id = ${f.at} AND c.status = 'ok') AS at_time`
    : '';
  const { results } = await db.prepare(`SELECT ${LIST_COLS}, a.raw_json${at} FROM attendees a ${f.cond} ${f.order}`)
    .bind(...f.params).all<Record<string, unknown>>();
  const checkins = await checkinsFor(db, results);
  const header = ['code', 'name', 'email', 'phone', 'college', 'registered_for', ...(f.at ? ['checked_in_here_at'] : []), 'checked_in_for', 'added'];
  const rows = results.map((r) => [
    regCode(r.id as number), r.name, r.email, r.phone, r.institution,
    KINDS.filter((k) => (r.reg_mask as number) & KIND_BIT[k]).map((k) => KIND_LABEL[k]).join(', '),
    ...(f.at ? [r.at_time ? isoIst(r.at_time as number) : ''] : []),
    (checkins.get(r.id as number) ?? []).map((t) => `${t.day} ${t.label}`).join('; '),
    r.added_by !== null ? 'by hand' : 'sheet',
  ]);
  return csvResponse('registrants.csv', toCsv(header, rows));
});

/** Cancel a registration: the pass stops working and they leave every count. Their history stays. */
people.post('/registrants/:id/cancel', async (c) => {
  const id = idParam(c.req.param('id'));
  const note = str((await readJson(c.req)).reason, 200) || null;
  const db = c.env.DB;
  const now = Date.now();
  const [upd] = await db.batch([
    // updated_at: offline laptops pick the change up on their next sync.
    db.prepare(
      `UPDATE attendees SET cancelled_at = ?2, cancelled_by = ?3, cancel_note = ?4, updated_at = ?2, scan_v = scan_v + 1
       WHERE id = ?1 AND is_test = 0 AND cancelled_at IS NULL RETURNING name`,
    ).bind(id, now, c.get('user').id, note),
    ...countStatements(db),
  ]);
  const done = upd.results[0] as { name: string } | undefined;
  if (!done) {
    const row = await db.prepare('SELECT cancelled_at FROM attendees WHERE id = ?1 AND is_test = 0').bind(id).first();
    if (!row) throw new HttpError(404, 'Registrant not found.');
  } else {
    await logChange(db, c.get('user').username, `Cancelled ${done.name} (code ${regCode(id)})${note ? `: ${note}` : ''}`);
  }
  return c.json({ ok: true });
});

people.post('/registrants/:id/restore', async (c) => {
  const id = idParam(c.req.param('id'));
  const db = c.env.DB;
  const now = Date.now();
  const [upd] = await db.batch([
    db.prepare(
      `UPDATE attendees SET cancelled_at = NULL, cancelled_by = NULL, cancel_note = NULL, updated_at = ?2, scan_v = scan_v + 1
       WHERE id = ?1 AND is_test = 0 RETURNING name`,
    ).bind(id, now),
    ...countStatements(db),
  ]);
  const done = upd.results[0] as { name: string } | undefined;
  if (!done) throw new HttpError(404, 'Registrant not found.');
  await logChange(db, c.get('user').username, `Restored ${done.name} (code ${regCode(id)})`);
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
       WHERE is_test = 0 AND cancelled_at IS NULL AND institution IS NOT NULL AND institution != '' GROUP BY institution ORDER BY institution COLLATE NOCASE`,
    ),
    db.prepare(
      `WITH v AS (SELECT j.key AS k, j.value AS v, COUNT(*) AS n FROM attendees a, json_each(a.raw_json) j
                  WHERE a.is_test = 0 AND a.cancelled_at IS NULL AND j.type = 'text' AND j.value != '' GROUP BY j.key, j.value),
            keep AS (SELECT k FROM v GROUP BY k HAVING COUNT(*) BETWEEN 2 AND ${MAX_VALUES} AND MAX(n) > 1)
       SELECT v.k, v.v, v.n FROM v JOIN keep USING (k) ORDER BY v.k, v.v COLLATE NOCASE`,
    ),
    db.prepare('SELECT raw_json FROM attendees WHERE is_test = 0 AND cancelled_at IS NULL ORDER BY id LIMIT 1'),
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
              a.upload_id, u.filename, u.created_at AS upload_at, a.added_by, ab.username AS added_by_name,
              a.cancelled_at, a.cancel_note, cb.username AS cancelled_by_name, a.pass_given_at, pg.username AS pass_given_by_name,
              a.no_email_dismissed_at, nd.username AS no_email_dismissed_by_name,
              (${HELD()}) AS held
       FROM attendees a LEFT JOIN uploads u ON u.id = a.upload_id LEFT JOIN admins ab ON ab.id = a.added_by
       LEFT JOIN admins cb ON cb.id = a.cancelled_by LEFT JOIN admins pg ON pg.id = a.pass_given_by
       LEFT JOIN admins nd ON nd.id = a.no_email_dismissed_by WHERE a.id = ?1`,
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
    passGiven: a.pass_given_at !== null ? { at: a.pass_given_at as number, by: (a.pass_given_by_name as string | null) ?? null } : null,
    noEmailDismissed: a.no_email_dismissed_at !== null ? { at: a.no_email_dismissed_at as number, by: (a.no_email_dismissed_by_name as string | null) ?? null } : null,
    mailHeld: a.held === 1,
    createdAt: a.created_at as number,
    upload: a.upload_id && a.filename !== null
      ? { id: a.upload_id as number, filename: a.filename as string, createdAt: a.upload_at as number }
      : null,
    byHand: a.added_by !== null ? { by: (a.added_by_name as string | null) ?? null } : null,
    cancelled: a.cancelled_at !== null
      ? { at: a.cancelled_at as number, by: (a.cancelled_by_name as string | null) ?? null, note: (a.cancel_note as string | null) ?? null }
      : null,
    history,
  });
});

/**
 * Add one person by hand: someone registering at the counter, or missing from the sheet. They get a
 * pass straight away and are marked as added by hand. Someone with the same name and email cannot be
 * added twice; a look-alike (same email, phone or name) needs confirm: true.
 */
people.post('/registrants', async (c) => {
  const b = await readJson(c.req);
  const name = str(b.name, 200).replace(/\s+/g, ' ');
  if (!nameKey(name)) throw new HttpError(400, 'Give their name.');
  const typed = str(b.email, 254);
  const email = fixEmail(typed).email;
  if (typed && !email) throw new HttpError(400, 'That email address does not look right. Leave it empty if they have none.');
  const phone = str(b.phone, 50) || null;
  const institution = str(b.institution, 200) || null;
  const regs = typeof b.regs === 'number' && Number.isFinite(b.regs) ? Math.trunc(b.regs) & ALL_BITS : 0;
  if (!regs) throw new HttpError(400, 'Pick at least one event.');
  const key = personKey(email, name, phone);
  const db = c.env.DB;

  const { results: everyone } = await db
    .prepare('SELECT id, name, email, phone, institution, match_key, cancelled_at FROM attendees WHERE is_test = 0')
    .all<{ id: number; name: string; email: string; phone: string | null; institution: string | null; match_key: string; cancelled_at: number | null }>();
  const nk = nameKey(name);
  const pk = phoneKey(phone);
  const matches: PersonMatch[] = [];
  for (const p of everyone) {
    const why =
      p.match_key === key ? 'same name and email'
      : email && p.email === email ? 'same email'
      : pk && phoneKey(p.phone) === pk ? 'same phone'
      : nameKey(p.name) === nk ? 'same name'
      : '';
    if (why) matches.push({ id: p.id, name: p.name, email: p.email, institution: p.institution, phone: p.phone, why: p.cancelled_at ? `${why}, cancelled` : why });
  }
  const same = matches.find((m) => m.why.startsWith('same name and email'));
  if (same) {
    const error = same.why.endsWith('cancelled')
      ? `${same.name} was registered and then cancelled, code ${regCode(same.id)}. Restore them on their page instead.`
      : `${same.name} is already registered, code ${regCode(same.id)}.`;
    return c.json({ error, matches: [same] }, 409);
  }
  if (matches.length && b.confirm !== true) {
    return c.json({ error: 'Someone like this is already registered. Check it is not the same person.', matches: matches.slice(0, 10) }, 409);
  }

  const token = newToken();
  const now = Date.now();
  const [ins] = await db.batch([
    db.prepare(
      `INSERT INTO attendees (match_key, email, name, phone, institution, token, reg_mask, raw_json, added_by, created_at, mail_hold)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 1) RETURNING id`,
    ).bind(key, email, name, phone, institution, token, regs, JSON.stringify(clipRaw(b.raw)), c.get('user').id, now),
    db.prepare(
      `INSERT INTO eligibility (attendee_id, kind, day)
       SELECT a.id, k.column1, 0 FROM attendees a, ${KIND_TABLE} k WHERE a.token = ?1 AND (a.reg_mask & k.column2) != 0`,
    ).bind(token),
    ...countStatements(db),
  ]);
  const id = (ins.results[0] as { id: number }).id;
  await logChange(db, c.get('user').username, `Added ${name} by hand (code ${regCode(id)})`);
  return c.json({ person: { id, name, email, passUrl: passUrl(c.req.url, token) } satisfies AddedPerson });
});

people.post('/checkins/:id/undo', async (c) => {
  const id = c.req.param('id');
  if (!CHECKIN_ID_RE.test(id)) throw new HttpError(404, 'Check-in not found.');
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);
  const reason = str(body?.reason, 200) || null;
  const db = c.env.DB;
  const user = c.get('user');
  const now = Date.now();
  const row = await db.prepare(
    `SELECT k.attendee_id, k.checkpoint_id, k.status, a.name, ${WINDOW_NAME_SQL('k.checkpoint_id')} AS window
     FROM checkins k JOIN attendees a ON a.id = k.attendee_id WHERE k.id = ?1`,
  )
    .bind(id)
    .first<{ attendee_id: number; checkpoint_id: number; status: string; name: string; window: string | null }>();
  if (!row) throw new HttpError(404, 'Check-in not found.');
  if (row.status === 'undone') return c.json({ ok: true });
  const log = () =>
    logChange(db, user.username, `Undid the check-in of ${row.name} at ${row.window ?? 'a deleted window'}${reason ? `: ${reason}` : ''}`);

  const mark = db.prepare(
    `UPDATE checkins SET status = 'undone', changed_by = ?2, note = ?3, updated_at = ?4 WHERE id = ?1 AND status = ?5`,
  ).bind(id, user.id, reason, now, row.status);
  if (row.status !== 'ok') {
    await mark.run();
    await log();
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
         AND NOT EXISTS (SELECT 1 FROM checkins k JOIN checkpoints p ON p.id = k.checkpoint_id AND p.deleted_at IS NULL
                         WHERE k.attendee_id = ?2 AND k.status = 'ok' AND k.id != ?1)`,
    ).bind(id, row.attendee_id),
    db.prepare(
      `UPDATE attendees SET first_checkin_at =
         (SELECT MIN(${T('c')}) FROM checkins c JOIN checkpoints p ON p.id = c.checkpoint_id AND p.deleted_at IS NULL
          WHERE c.attendee_id = ?2 AND c.status = 'ok' AND c.id != ?1)
       WHERE id = ?2 AND ${stillOk}`,
    ).bind(id, row.attendee_id),
    mark,
  ]);
  await log();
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

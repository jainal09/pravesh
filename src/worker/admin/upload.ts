// Registration import. The browser parses the Excel file, matches its rows to the people already
// imported and sends compact JSON: new people in chunks, then the people whose row changed.
// Nobody is ever deleted by an upload. A person is identified by match_key (see personKey).

import { Hono } from 'hono';
import type { AppEnv } from '../env';
import type { ColumnMapping, PersonRow, UploadDetail, UploadLog, UploadReport } from '../../shared/api';
import { KIND_BIT, KINDS, clipRaw, fixEmail, nameKey, personKey } from '../../shared/core';
import { idParam, parseJson, readJson, str } from '../db';
import { HttpError, clampInt, newToken } from '../util';

const MAX_ROWS = 100;
const ALL_BITS = KINDS.reduce((m, k) => m | KIND_BIT[k], 0);
/** The five kinds as a table: (kind, bit). */
const KIND_TABLE = `(VALUES ${KINDS.map((k) => `('${k}', ${KIND_BIT[k]})`).join(', ')})`;
const BIT_OF_KIND = `CASE kind ${KINDS.map((k) => `WHEN '${k}' THEN ${KIND_BIT[k]}`).join(' ')} ELSE 0 END`;
/** Element i of each item of the JSON array bound to `?n`. */
const col = (i: number) => `json_extract(j.value, '$[${i}]')`;

export const toUploadLog = (r: Record<string, unknown>): UploadLog => ({
  id: r.id as number,
  filename: r.filename as string,
  total: r.total as number,
  newRows: r.new_rows as number,
  updated: (r.updated as number) ?? 0,
  skipped: r.skipped as number,
  invalid: r.invalid as number,
  createdAt: r.created_at as number,
  by: (r.username as string | null) ?? null,
});

const UPLOAD_SQL =
  'SELECT u.id, u.filename, u.total, u.new_rows, u.updated, u.skipped, u.invalid, u.created_at, a.username FROM uploads u LEFT JOIN admins a ON a.id = u.admin_id';
const MAX_REPORT = 400_000;

interface CleanRow {
  key: string; email: string; name: string; phone: string | null; institution: string | null; team: string | null; regs: number; raw: string;
}

/** Keeps the whole sheet row, within sane limits. */
function cleanRaw(v: unknown): string {
  const json = JSON.stringify(clipRaw(v));
  return json.length > 32_000 ? '{}' : json;
}

/** A row as the browser sent it, checked again. An email that is not an address is stored as ''. */
function cleanRow(r: unknown): CleanRow | null {
  if (!r || typeof r !== 'object') return null;
  const o = r as Record<string, unknown>;
  const email = typeof o.email === 'string' ? fixEmail(o.email).email : '';
  const name = str(o.name, 200).replace(/\s+/g, ' ');
  if (!nameKey(name)) return null;
  const phone = str(o.phone, 50) || null;
  const regs = typeof o.regs === 'number' && Number.isFinite(o.regs) ? Math.trunc(o.regs) & ALL_BITS : 0;
  return {
    key: personKey(email, name, phone), email, name, phone, institution: str(o.institution, 200) || null, team: str(o.team, 100) || null,
    regs, raw: cleanRaw(o.raw),
  };
}

function rowsOf(b: Record<string, unknown>): unknown[] {
  if (!Array.isArray(b.rows)) throw new HttpError(400, 'rows must be an array.');
  if (b.rows.length > MAX_ROWS) throw new HttpError(400, `Send at most ${MAX_ROWS} rows at a time.`);
  return b.rows;
}

function uploadIdOf(b: Record<string, unknown>): number {
  const id = Number(b.uploadId);
  if (!Number.isSafeInteger(id) || id <= 0) throw new HttpError(400, 'Missing uploadId.');
  return id;
}

const upload = new Hono<AppEnv>();

upload.get('/upload/mapping', async (c) => {
  const row = await c.env.DB.prepare('SELECT mapping_json FROM column_mappings WHERE id = 1').first<{ mapping_json: string }>();
  return c.json({ mapping: parseJson<ColumnMapping | null>(row?.mapping_json, null) });
});

/** Everyone already imported, so the browser can tell new people from changed and unchanged ones. */
upload.get('/upload/people', async (c) => {
  const people = await c.env.DB.prepare(
    `SELECT id, email, name, COALESCE(phone, ''), COALESCE(institution, ''), reg_mask, COALESCE(raw_json, '{}'), added_by IS NOT NULL,
            COALESCE(team, '')
     FROM attendees WHERE is_test = 0 ORDER BY id`,
  ).raw<PersonRow>();
  c.header('cache-control', 'no-store');
  return c.json({ people });
});

upload.post('/upload/start', async (c) => {
  const b = await readJson(c.req);
  const mapping = b.mapping && typeof b.mapping === 'object' ? JSON.stringify(b.mapping) : null;
  if (mapping && mapping.length > 20_000) throw new HttpError(400, 'Column mapping is too large.');
  let report = b.report && typeof b.report === 'object' && !Array.isArray(b.report) ? JSON.stringify(b.report) : null;
  if (report && report.length > MAX_REPORT) report = null;
  const db = c.env.DB;
  const now = Date.now();
  const stmts = [
    db.prepare(
      'INSERT INTO uploads (admin_id, filename, total, skipped, invalid, created_at, report_json) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) RETURNING id',
    ).bind(
      c.get('user').id,
      str(b.filename, 200) || 'upload.xlsx',
      clampInt(b.total, 0, 1_000_000, 0),
      clampInt(b.skipped, 0, 1_000_000, 0),
      clampInt(b.invalid, 0, 1_000_000, 0),
      now,
      report,
    ),
  ];
  if (mapping) {
    stmts.push(
      db.prepare(
        `INSERT INTO column_mappings (id, mapping_json, updated_at) VALUES (1, ?1, ?2)
         ON CONFLICT(id) DO UPDATE SET mapping_json = excluded.mapping_json, updated_at = excluded.updated_at`,
      ).bind(mapping, now),
    );
  }
  const [ins] = await db.batch(stmts);
  return c.json({ uploadId: (ins.results[0] as { id: number }).id });
});

upload.post('/upload/rows', async (c) => {
  const b = await readJson(c.req);
  const uploadId = uploadIdOf(b);
  const sent = rowsOf(b);
  const rows = sent.map(cleanRow).filter((r): r is CleanRow => r !== null);
  if (!rows.length) return c.json({ inserted: 0, skipped: sent.length });

  const db = c.env.DB;
  const now = Date.now();
  const json = JSON.stringify(rows.map((r) => [r.key, r.email, r.name, r.phone, r.institution, newToken(), r.regs, r.raw, r.team]));
  // match_key is unique, so a chunk sent twice (a retry) adds nobody the second time.
  // Selecting through the WHERE refuses rows for an upload that does not exist.
  const insert = db.prepare(
    `INSERT OR IGNORE INTO attendees (match_key, email, name, phone, institution, token, reg_mask, raw_json, team, upload_id, created_at)
     SELECT ${[0, 1, 2, 3, 4, 5, 6, 7, 8].map(col).join(', ')}, ?1, ?2 FROM json_each(?3) j
     WHERE EXISTS (SELECT 1 FROM uploads WHERE id = ?1)`,
  ).bind(uploadId, now, json);
  // The rows just inserted are exactly those with this upload id and this timestamp (attendees_upload index).
  const justAdded = 'FROM attendees WHERE upload_id = ?1 AND created_at = ?2';
  const res = await db.batch([
    insert,
    db.prepare(
      `INSERT OR IGNORE INTO eligibility (attendee_id, kind, day)
       SELECT a.id, k.column1, 0 FROM attendees a, ${KIND_TABLE} k
       WHERE a.upload_id = ?1 AND a.created_at = ?2 AND (a.reg_mask & k.column2) != 0`,
    ).bind(uploadId, now),
    db.prepare(`UPDATE meta SET value = CAST(value AS INTEGER) + (SELECT COUNT(*) ${justAdded}) WHERE key = 'attendees_total'`).bind(uploadId, now),
    db.prepare(`UPDATE uploads SET new_rows = new_rows + (SELECT COUNT(*) ${justAdded}) WHERE id = ?1`).bind(uploadId, now),
  ]);
  const inserted = res[0].meta.changes ?? 0;
  return c.json({ inserted, skipped: sent.length - inserted });
});

/**
 * People whose row changed in the sheet. Their registrations follow the sheet. A new email address
 * clears "emailed", so the pass goes out again to the corrected address.
 */
upload.post('/upload/update', async (c) => {
  const b = await readJson(c.req);
  const uploadId = uploadIdOf(b);
  const rows: (CleanRow & { id: number })[] = [];
  for (const r of rowsOf(b)) {
    const id = (r as { id?: unknown } | null)?.id;
    const clean = cleanRow(r);
    if (clean && Number.isSafeInteger(id) && (id as number) > 0) rows.push({ ...clean, id: id as number });
  }
  if (!rows.length) return c.json({ updated: 0 });

  const db = c.env.DB;
  const now = Date.now();
  const json = JSON.stringify(rows.map((r) => [r.id, r.key, r.email, r.name, r.phone, r.institution, r.regs, r.raw, r.team]));
  const ids = '(SELECT json_extract(value, \'$[0]\') FROM json_each(?1))';
  const [upd] = await db.batch([
    // OR IGNORE: a row whose new key belongs to someone else is left as it was.
    db.prepare(
      `UPDATE OR IGNORE attendees SET match_key = u.k, email = u.e, name = u.n, phone = u.p, institution = u.i,
         reg_mask = u.m, raw_json = u.r, team = u.t, updated_at = ?2,
         emailed_at = CASE WHEN attendees.email = u.e THEN attendees.emailed_at END,
         emailed_via = CASE WHEN attendees.email = u.e THEN attendees.emailed_via END,
         mail_round = attendees.mail_round + (attendees.email != u.e AND attendees.emailed_at IS NOT NULL)
       FROM (SELECT ${col(0)} AS id, ${col(1)} AS k, ${col(2)} AS e, ${col(3)} AS n, ${col(4)} AS p, ${col(5)} AS i,
               ${col(6)} AS m, ${col(7)} AS r, ${col(8)} AS t FROM json_each(?1) j) AS u
       WHERE attendees.id = u.id AND attendees.is_test = 0 AND EXISTS (SELECT 1 FROM uploads WHERE id = ?3)`,
    ).bind(json, now, uploadId),
    db.prepare(
      `DELETE FROM eligibility WHERE day = 0 AND attendee_id IN ${ids}
         AND ((SELECT reg_mask FROM attendees a WHERE a.id = eligibility.attendee_id) & (${BIT_OF_KIND})) = 0`,
    ).bind(json),
    db.prepare(
      `INSERT OR IGNORE INTO eligibility (attendee_id, kind, day)
       SELECT a.id, k.column1, 0 FROM attendees a, ${KIND_TABLE} k WHERE a.id IN ${ids} AND (a.reg_mask & k.column2) != 0`,
    ).bind(json),
  ]);
  const updated = upd.meta.changes ?? 0;
  if (updated) await db.prepare('UPDATE uploads SET updated = updated + ?2 WHERE id = ?1').bind(uploadId, updated).run();
  return c.json({ updated });
});

/** SQL: someone the counts include: not a test pass, not cancelled. `a` is the attendees alias. */
export const COUNTED = (a = 'a') => `${a}.is_test = 0 AND ${a}.cancelled_at IS NULL`;

const BIT_OF = (col: string) => `(CASE ${col} ${KINDS.map((k) => `WHEN '${k}' THEN ${KIND_BIT[k]}`).join(' ')} ELSE 0 END)`;

/** How many people each window for one sheet value (Quiz Category = Junior Quiz) lets in. */
export const FOR_COUNT_SQL = `UPDATE checkpoints SET for_count = (
  SELECT COUNT(*) FROM attendees a
  WHERE ${COUNTED()} AND (a.reg_mask & ${BIT_OF('COALESCE(checkpoints.for_kind, checkpoints.kind)')}) != 0
    AND EXISTS (SELECT 1 FROM json_each(a.raw_json) j WHERE j.key = checkpoints.for_col AND j.value = checkpoints.for_val))
  WHERE for_col IS NOT NULL`;

/** Recompute the cached registration counts the dashboard reads. Counted people only (see COUNTED). */
export function countStatements(db: D1Database): D1PreparedStatement[] {
  const regJson = `json_object(${KINDS.map((k) => `'${k}', COALESCE(SUM((reg_mask & ${KIND_BIT[k]}) != 0), 0)`).join(', ')})`;
  return [
    db.prepare(`UPDATE meta SET value = (SELECT ${regJson} FROM attendees a WHERE ${COUNTED()}) WHERE key = 'reg_counts'`),
    db.prepare(
      `UPDATE meta SET value = COALESCE((SELECT json_group_object(kind, json(o)) FROM
         (SELECT kind, json_group_object(day, n) AS o FROM
           (SELECT e.kind, e.day, COUNT(*) AS n FROM eligibility e JOIN attendees a ON a.id = e.attendee_id
            WHERE ${COUNTED()} GROUP BY e.kind, e.day) GROUP BY kind)), '{}')
       WHERE key = 'elig_counts'`,
    ),
    db.prepare(`UPDATE meta SET value = (SELECT COUNT(*) FROM attendees a WHERE ${COUNTED()}) WHERE key = 'attendees_total'`),
    // A corrected email address clears "emailed", so count again.
    db.prepare(`UPDATE meta SET value = (SELECT COUNT(*) FROM attendees a WHERE a.emailed_at IS NOT NULL AND ${COUNTED()}) WHERE key = 'attendees_emailed'`),
    db.prepare(FOR_COUNT_SQL),
  ];
}

/** Recomputes the cached counts once the last chunk is in, and returns the log entry. */
upload.post('/upload/finish', async (c) => {
  const uploadId = idParam(String((await readJson(c.req)).uploadId));
  const db = c.env.DB;
  const res = await db.batch([
    ...countStatements(db),
    // total = people in the file; skipped = those already here and unchanged.
    db.prepare(
      `UPDATE uploads SET new_rows = (SELECT COUNT(*) FROM attendees WHERE upload_id = ?1),
         skipped = MAX(total - updated - (SELECT COUNT(*) FROM attendees WHERE upload_id = ?1), 0)
       WHERE id = ?1`,
    ).bind(uploadId),
    db.prepare(`${UPLOAD_SQL} WHERE u.id = ?1`).bind(uploadId),
  ]);
  const row = res[res.length - 1].results[0] as Record<string, unknown> | undefined;
  if (!row) throw new HttpError(404, 'Upload not found.');
  return c.json({ upload: toUploadLog(row) });
});

/** One upload: its saved report, and everyone it added (with their current name). */
upload.get('/uploads/:id', async (c) => {
  const id = idParam(c.req.param('id'));
  const db = c.env.DB;
  const [u, rep, added] = await db.batch([
    db.prepare(`${UPLOAD_SQL} WHERE u.id = ?1`).bind(id),
    db.prepare('SELECT report_json FROM uploads WHERE id = ?1').bind(id),
    db.prepare('SELECT id, name, email FROM attendees WHERE upload_id = ?1 AND is_test = 0 ORDER BY id LIMIT 5000').bind(id),
  ]);
  const row = u.results[0] as Record<string, unknown> | undefined;
  if (!row) throw new HttpError(404, 'Upload not found.');
  c.header('cache-control', 'no-store');
  return c.json<UploadDetail>({
    upload: toUploadLog(row),
    report: parseJson<UploadReport | null>((rep.results[0] as { report_json: string | null } | undefined)?.report_json, null),
    added: added.results as UploadDetail['added'],
  });
});

upload.get('/uploads', async (c) => {
  const { results } = await c.env.DB.prepare(`${UPLOAD_SQL} ORDER BY u.id DESC LIMIT 200`).all();
  c.header('cache-control', 'no-store');
  return c.json({ uploads: (results as Record<string, unknown>[]).map(toUploadLog) });
});

export default upload;

// Registration import. The browser parses the Excel file and sends compact JSON rows in chunks.
// Existing emails are never updated: rows go in with INSERT OR IGNORE on the unique email.

import { Hono } from 'hono';
import type { AppEnv } from '../env';
import type { ColumnMapping, UploadLog } from '../../shared/api';
import { EMAIL_RE, KIND_BIT, KINDS, normEmail } from '../../shared/core';
import { chunk, idParam, parseJson, placeholders, readJson, str } from '../db';
import { HttpError, clampInt, newToken } from '../util';

const MAX_ROWS = 100;
const MAX_PREVIEW = 5000;
const ROW_PARAMS = 7; // email, name, phone, institution, token, reg_mask, raw_json
const ROWS_PER_INSERT = Math.floor((100 - 2) / ROW_PARAMS); // ?1 upload id and ?2 time are shared
const ALL_BITS = KINDS.reduce((m, k) => m | KIND_BIT[k], 0);

export const toUploadLog = (r: Record<string, unknown>): UploadLog => ({
  id: r.id as number,
  filename: r.filename as string,
  total: r.total as number,
  newRows: r.new_rows as number,
  skipped: r.skipped as number,
  invalid: r.invalid as number,
  createdAt: r.created_at as number,
  by: (r.username as string | null) ?? null,
});

const UPLOAD_SQL = 'SELECT u.*, a.username FROM uploads u LEFT JOIN admins a ON a.id = u.admin_id';

interface CleanRow { email: string; name: string; phone: string | null; institution: string | null; regs: number; raw: string }

/** Keeps the whole sheet row, within sane limits. */
function cleanRaw(v: unknown): string {
  const out: Record<string, string> = {};
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    let n = 0;
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (++n > 150) break;
      if (val === null || val === undefined) continue;
      out[k.slice(0, 200)] = String(val).slice(0, 2000);
    }
  }
  const json = JSON.stringify(out);
  return json.length > 32_000 ? '{}' : json;
}

function cleanRow(r: unknown): CleanRow | null {
  if (!r || typeof r !== 'object') return null;
  const o = r as Record<string, unknown>;
  const email = typeof o.email === 'string' ? normEmail(o.email) : '';
  const name = str(o.name, 200).replace(/\s+/g, ' ');
  if (!name || email.length > 254 || !EMAIL_RE.test(email)) return null;
  const regs = typeof o.regs === 'number' && Number.isFinite(o.regs) ? Math.trunc(o.regs) & ALL_BITS : 0;
  return { email, name, phone: str(o.phone, 50) || null, institution: str(o.institution, 200) || null, regs, raw: cleanRaw(o.raw) };
}

const upload = new Hono<AppEnv>();

upload.get('/upload/mapping', async (c) => {
  const row = await c.env.DB.prepare('SELECT mapping_json FROM column_mappings WHERE id = 1').first<{ mapping_json: string }>();
  return c.json({ mapping: parseJson<ColumnMapping | null>(row?.mapping_json, null) });
});

/** Which of these emails are already imported (email index lookups only). */
upload.post('/upload/preview', async (c) => {
  const b = await readJson(c.req);
  if (!Array.isArray(b.emails)) throw new HttpError(400, 'emails must be an array.');
  if (b.emails.length > MAX_PREVIEW) throw new HttpError(400, `Preview at most ${MAX_PREVIEW} emails at a time.`);
  const emails = [...new Set((b.emails as unknown[]).filter((e): e is string => typeof e === 'string').map(normEmail))]
    .filter((e) => e && e.length <= 254);
  if (!emails.length) return c.json({ existing: [] });
  const db = c.env.DB;
  const res = await db.batch(
    chunk(emails).map((part) => db.prepare(`SELECT email FROM attendees WHERE email IN (${placeholders(part.length)})`).bind(...part)),
  );
  return c.json({ existing: res.flatMap((r) => (r.results as { email: string }[]).map((x) => x.email)) });
});

upload.post('/upload/start', async (c) => {
  const b = await readJson(c.req);
  const mapping = b.mapping && typeof b.mapping === 'object' ? JSON.stringify(b.mapping) : null;
  if (mapping && mapping.length > 20_000) throw new HttpError(400, 'Column mapping is too large.');
  const db = c.env.DB;
  const now = Date.now();
  const stmts = [
    db.prepare(
      'INSERT INTO uploads (admin_id, filename, total, skipped, invalid, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6) RETURNING id',
    ).bind(
      c.get('user').id,
      str(b.filename, 200) || 'upload.xlsx',
      clampInt(b.total, 0, 1_000_000, 0),
      clampInt(b.skipped, 0, 1_000_000, 0),
      clampInt(b.invalid, 0, 1_000_000, 0),
      now,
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
  const uploadId = Number(b.uploadId);
  if (!Number.isSafeInteger(uploadId) || uploadId <= 0) throw new HttpError(400, 'Missing uploadId.');
  if (!Array.isArray(b.rows)) throw new HttpError(400, 'rows must be an array.');
  if (b.rows.length > MAX_ROWS) throw new HttpError(400, `Send at most ${MAX_ROWS} rows at a time.`);
  const rows = (b.rows as unknown[]).map(cleanRow).filter((r): r is CleanRow => r !== null);
  if (!rows.length) return c.json({ inserted: 0, skipped: b.rows.length });

  const db = c.env.DB;
  const now = Date.now();
  const inserts = chunk(rows, ROWS_PER_INSERT).map((part) => {
    const values = part.map((_, i) => `(${placeholders(ROW_PARAMS, 2 + i * ROW_PARAMS)})`).join(', ');
    const params = part.flatMap((r) => [r.email, r.name, r.phone, r.institution, newToken(), r.regs, r.raw]);
    // Selecting from VALUES lets the WHERE refuse rows for an upload that does not exist.
    return db.prepare(
      `INSERT OR IGNORE INTO attendees (email, name, phone, institution, token, reg_mask, raw_json, upload_id, created_at)
       SELECT column1, column2, column3, column4, column5, column6, column7, ?1, ?2 FROM (VALUES ${values})
       WHERE EXISTS (SELECT 1 FROM uploads WHERE id = ?1)`,
    ).bind(uploadId, now, ...params);
  });
  // The rows just inserted are exactly those with this upload id and this timestamp (attendees_upload index).
  const justAdded = 'FROM attendees WHERE upload_id = ?1 AND created_at = ?2';
  const elig = KINDS.map((k) =>
    db.prepare(`INSERT OR IGNORE INTO eligibility (attendee_id, kind, day) SELECT id, '${k}', 0 ${justAdded} AND (reg_mask & ${KIND_BIT[k]}) != 0`)
      .bind(uploadId, now),
  );
  const counters = [
    db.prepare(`UPDATE meta SET value = CAST(value AS INTEGER) + (SELECT COUNT(*) ${justAdded}) WHERE key = 'attendees_total'`).bind(uploadId, now),
    db.prepare(`UPDATE uploads SET new_rows = new_rows + (SELECT COUNT(*) ${justAdded}) WHERE id = ?1`).bind(uploadId, now),
  ];
  const res = await db.batch([...inserts, ...elig, ...counters]);
  const inserted = res.slice(0, inserts.length).reduce((n, r) => n + (r.meta.changes ?? 0), 0);
  return c.json({ inserted, skipped: b.rows.length - inserted });
});

/** Recomputes the cached counts once the last chunk is in, and returns the log entry. */
upload.post('/upload/finish', async (c) => {
  const uploadId = idParam(String((await readJson(c.req)).uploadId));
  const db = c.env.DB;
  const regJson = `json_object(${KINDS.map((k) => `'${k}', COALESCE(SUM((reg_mask & ${KIND_BIT[k]}) != 0), 0)`).join(', ')})`;
  const res = await db.batch([
    db.prepare(`UPDATE meta SET value = (SELECT ${regJson} FROM attendees) WHERE key = 'reg_counts'`),
    db.prepare(
      `UPDATE meta SET value = COALESCE((SELECT json_group_object(kind, json(o)) FROM
         (SELECT kind, json_group_object(day, n) AS o FROM
           (SELECT kind, day, COUNT(*) AS n FROM eligibility GROUP BY kind, day) GROUP BY kind)), '{}')
       WHERE key = 'elig_counts'`,
    ),
    db.prepare("UPDATE meta SET value = (SELECT COUNT(*) FROM attendees) WHERE key = 'attendees_total'"),
    db.prepare(
      `UPDATE uploads SET new_rows = (SELECT COUNT(*) FROM attendees WHERE upload_id = ?1),
         skipped = MAX(total - invalid - (SELECT COUNT(*) FROM attendees WHERE upload_id = ?1), 0)
       WHERE id = ?1`,
    ).bind(uploadId),
    db.prepare(`${UPLOAD_SQL} WHERE u.id = ?1`).bind(uploadId),
  ]);
  const row = res[4].results[0] as Record<string, unknown> | undefined;
  if (!row) throw new HttpError(404, 'Upload not found.');
  return c.json({ upload: toUploadLog(row) });
});

upload.get('/uploads', async (c) => {
  const { results } = await c.env.DB.prepare(`${UPLOAD_SQL} ORDER BY u.id DESC LIMIT 200`).all();
  c.header('cache-control', 'no-store');
  return c.json({ uploads: (results as Record<string, unknown>[]).map(toUploadLog) });
});

export default upload;

// Mail merge: batches of people to email, their CSV, and "mark as emailed".

import { Hono } from 'hono';
import type { AppEnv } from '../env';
import type { ColumnMapping, EmailBatch, EmailSummary, HeldMail, SetAside } from '../../shared/api';
import { CsvSender, renderPassEmail } from '../email';
import { idParam, logChange, parseJson, readJson } from '../db';
import { HELD } from './upload';
import { passUrl } from '../pass';
import { HttpError, csvResponse } from '../util';
import { regCode } from '../../shared/core';

/** Real, not cancelled, no usable email: who the "no usable email" warning is about. */
const NO_EMAIL = "email = '' AND is_test = 0 AND cancelled_at IS NULL";

const BATCH_SQL = 'SELECT b.*, a.username FROM email_batches b LEFT JOIN admins a ON a.id = b.admin_id';

const toBatch = (r: Record<string, unknown>): EmailBatch => ({
  id: r.id as number,
  scope: r.scope === 'all' ? 'all' : 'new',
  count: r.count as number,
  createdAt: r.created_at as number,
  markedAt: (r.marked_at as number | null) ?? null,
  by: (r.username as string | null) ?? null,
});

/** People without a usable email whose pass was not given another way nor warning dismissed, and what the sheet's email column says. */
async function whoHasNoEmail(db: D1Database): Promise<EmailSummary['noEmailPeople']> {
  const [people, map] = await db.batch([
    db.prepare("SELECT id, name, raw_json FROM attendees WHERE email = '' AND is_test = 0 AND cancelled_at IS NULL AND pass_given_at IS NULL AND no_email_dismissed_at IS NULL ORDER BY name COLLATE NOCASE LIMIT 50"),
    db.prepare('SELECT mapping_json FROM column_mappings WHERE id = 1'),
  ]);
  const col = parseJson<ColumnMapping | null>((map.results[0] as { mapping_json?: string } | undefined)?.mapping_json, null)?.fields?.email?.column ?? '';
  return (people.results as { id: number; name: string; raw_json: string | null }[]).map((p) => ({
    id: p.id,
    name: p.name,
    typed: col ? String(parseJson<Record<string, unknown>>(p.raw_json, {})[col] ?? '') : '',
  }));
}

const mail = new Hono<AppEnv>();

mail.get('/email', async (c) => {
  const db = c.env.DB;
  const [meta, batches] = await db.batch([
    db.prepare(
      `SELECT key, value FROM meta WHERE key IN ('attendees_total', 'attendees_emailed', 'mailer_seen', 'mailer_sent')
       UNION ALL SELECT 'no_email', COUNT(*) FROM attendees WHERE email = '' AND is_test = 0 AND cancelled_at IS NULL
       UNION ALL SELECT 'pass_given', COUNT(*) FROM attendees WHERE email = '' AND is_test = 0 AND cancelled_at IS NULL AND pass_given_at IS NOT NULL
       UNION ALL SELECT 'dismissed', COUNT(*) FROM attendees WHERE ${NO_EMAIL} AND pass_given_at IS NULL AND no_email_dismissed_at IS NOT NULL
       UNION ALL SELECT 'held', COUNT(*) FROM attendees a WHERE ${HELD()}`,
    ),
    db.prepare(`${BATCH_SQL} ORDER BY b.id DESC LIMIT 100`),
  ]);
  const m = Object.fromEntries((meta.results as { key: string; value: string }[]).map((r) => [r.key, Number(r.value) || 0]));
  const passGiven = m.pass_given ?? 0;
  const dismissed = m.dismissed ?? 0;
  // Who the sheet sends to on its next run.
  const queue = await db
    .prepare("SELECT id, name FROM attendees WHERE emailed_at IS NULL AND email != '' AND mail_hold = 0 AND is_test = 0 AND cancelled_at IS NULL ORDER BY id LIMIT 10")
    .all<{ id: number; name: string }>();
  const noEmailPeople = (m.no_email ?? 0) > passGiven + dismissed ? await whoHasNoEmail(db) : [];
  // Given their pass another way, or warning dismissed: the collapsed list at the bottom of the page.
  const setAside = passGiven + dismissed
    ? (
        await db
          .prepare(
            `SELECT a.id, a.name,
                    CASE WHEN a.pass_given_at IS NOT NULL THEN 'given' ELSE 'dismissed' END AS why,
                    COALESCE(a.pass_given_at, a.no_email_dismissed_at) AS at,
                    COALESCE(pg.username, nd.username) AS "by"
             FROM attendees a LEFT JOIN admins pg ON pg.id = a.pass_given_by AND a.pass_given_at IS NOT NULL
             LEFT JOIN admins nd ON nd.id = a.no_email_dismissed_by AND a.pass_given_at IS NULL
             WHERE a.email = '' AND a.is_test = 0 AND a.cancelled_at IS NULL AND (a.pass_given_at IS NOT NULL OR a.no_email_dismissed_at IS NOT NULL)
             ORDER BY why, a.name COLLATE NOCASE LIMIT 300`,
          )
          .all<SetAside>()
      ).results
    : [];
  const total = m.attendees_total ?? 0;
  const emailed = m.attendees_emailed ?? 0;
  c.header('cache-control', 'no-store');
  return c.json<EmailSummary>({
    total,
    emailed,
    notEmailed: Math.max(total - emailed - (m.no_email ?? 0) - (m.held ?? 0), 0),
    held: m.held ?? 0,
    queuePeople: queue.results,
    noEmail: Math.max((m.no_email ?? 0) - passGiven - dismissed, 0),
    passGiven,
    dismissed,
    setAside,
    noEmailPeople,
    batches: (batches.results as Record<string, unknown>[]).map(toBatch),
    mailer: { configured: !!c.env.MAILER_KEY, lastSeen: m.mailer_seen || null, lastSent: m.mailer_sent || null },
  });
});

/**
 * Dismiss the "no usable email" warning for some people (the organisers chose not to email them), all of them,
 * or (dismissed: false) show it again. People given their pass another way are not touched.
 */
mail.post('/email/no-email/dismiss', async (c) => {
  const body = await readJson(c.req);
  const on = body.dismissed !== false;
  const all = body.all === true;
  const ids = Array.isArray(body.ids) ? [...new Set(body.ids.filter((x): x is number => Number.isInteger(x) && (x as number) > 0))].slice(0, 500) : [];
  if (!all && !ids.length) throw new HttpError(400, 'Say who: ids, or all.');
  const user = c.get('user');
  const rows = await c.env.DB.prepare(
    `UPDATE attendees SET no_email_dismissed_at = CASE WHEN ?1 THEN ?2 END, no_email_dismissed_by = CASE WHEN ?1 THEN ?3 END
     WHERE ${NO_EMAIL} AND pass_given_at IS NULL AND (no_email_dismissed_at IS NULL) = (?1 = 1)
       AND (?4 OR id IN (SELECT value FROM json_each(?5)))
     RETURNING name`,
  )
    .bind(on ? 1 : 0, Date.now(), user.id, all ? 1 : 0, JSON.stringify(ids))
    .all<{ name: string }>();
  const names = rows.results.map((r) => r.name);
  if (names.length) {
    const who = names.length > 5 ? `${names.slice(0, 5).join(', ')} and ${names.length - 5} more` : names.join(', ');
    await logChange(c.env.DB, user.username, on ? `Dismissed the no-usable-email warning for ${who}` : `Showed the no-usable-email warning again for ${who}`);
  }
  return c.json({ changed: names.length });
});

/** Freezes who is in this mail merge, so "mark as emailed" later marks exactly these people. */
mail.post('/email/batches', async (c) => {
  const scope = (await readJson(c.req)).scope === 'all' ? 'all' : 'new';
  const db = c.env.DB;
  // The batch runs as one transaction, so MAX(id) is the batch row inserted just before.
  const thisBatch = '(SELECT MAX(id) FROM email_batches)';
  const res = await db.batch([
    db.prepare('INSERT INTO email_batches (admin_id, scope, count, created_at) VALUES (?1, ?2, 0, ?3)').bind(c.get('user').id, scope, Date.now()),
    db.prepare(
      `INSERT INTO email_batch_items (batch_id, attendee_id)
       SELECT ${thisBatch}, id FROM attendees WHERE email != '' AND is_test = 0 AND cancelled_at IS NULL ${scope === 'new' ? 'AND emailed_at IS NULL AND mail_hold = 0' : ''}`,
    ),
    db.prepare(`UPDATE email_batches SET count = (SELECT COUNT(*) FROM email_batch_items WHERE batch_id = ${thisBatch}) WHERE id = ${thisBatch}`),
    db.prepare(`${BATCH_SQL} WHERE b.id = ${thisBatch}`),
  ]);
  return c.json({ batch: toBatch(res[3].results[0] as Record<string, unknown>) });
});

mail.get('/email/batches/:id/csv', async (c) => {
  const id = idParam(c.req.param('id'));
  const { results } = await c.env.DB.prepare(
    `SELECT a.name, a.email, a.token FROM email_batch_items i JOIN attendees a ON a.id = i.attendee_id
     WHERE i.batch_id = ?1 ORDER BY a.name COLLATE NOCASE`,
  ).bind(id).all<{ name: string; email: string; token: string }>();
  const sender = new CsvSender();
  for (const r of results) await sender.sendPassEmail({ name: r.name, email: r.email, passUrl: passUrl(c.req.url, r.token) });
  return csvResponse(`pravesh-email-batch-${id}.csv`, sender.csv());
});

mail.post('/email/batches/:id/mark', async (c) => {
  const id = idParam(c.req.param('id'));
  const db = c.env.DB;
  const now = Date.now();
  const pending = 'FROM attendees WHERE emailed_at IS NULL AND id IN (SELECT attendee_id FROM email_batch_items WHERE batch_id = ?1)';
  const [found, , marked] = await db.batch([
    db.prepare('UPDATE email_batches SET marked_at = ?2, marked_by = ?3 WHERE id = ?1').bind(id, now, c.get('user').id),
    // Count before marking, so the counter moves by exactly the rows that change.
    db.prepare(`UPDATE meta SET value = CAST(value AS INTEGER) + (SELECT COUNT(*) ${pending}) WHERE key = 'attendees_emailed'`).bind(id),
    db.prepare(`UPDATE attendees SET emailed_at = ?2, emailed_via = 'csv' WHERE emailed_at IS NULL AND id IN (SELECT attendee_id FROM email_batch_items WHERE batch_id = ?1)`)
      .bind(id, now),
  ]);
  if (!found.meta.changes) throw new HttpError(404, 'Batch not found.');
  return c.json({ marked: marked.meta.changes ?? 0 });
});

/** Who waits for "Send new emails": new people and changed addresses (the dashboard's banner). */
mail.get('/email/held', async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT a.id, a.name, a.email, a.mail_round, COUNT(*) OVER () AS n FROM attendees a WHERE ${HELD()} ORDER BY a.id LIMIT 30`,
  ).all<{ id: number; name: string; email: string; mail_round: number; n: number }>();
  c.header('cache-control', 'no-store');
  return c.json<HeldMail>({
    count: results[0]?.n ?? 0,
    people: results.map((r) => ({ id: r.id, name: r.name, email: r.email, why: r.mail_round > 0 ? 'changed' : 'new' })),
  });
});

/** "Send new emails": everyone waiting goes into the mailer's queue (and the next CSV export). */
mail.post('/email/release', async (c) => {
  const db = c.env.DB;
  const { results } = await db.prepare(`UPDATE attendees AS a SET mail_hold = 0 WHERE ${HELD()} RETURNING name`).all<{ name: string }>();
  if (results.length) {
    const names = results.slice(0, 10).map((r) => r.name).join(', ') + (results.length > 10 ? ` and ${results.length - 10} more` : '');
    await logChange(db, c.get('user').username, `Sent new emails: ${results.length === 1 ? '1 person' : `${results.length} people`} (${names})`);
  }
  return c.json({ released: results.length });
});

mail.get('/email/template', async (c) => {
  const row = await c.env.DB.prepare("SELECT value FROM meta WHERE key = 'event_name'").first<{ value: string }>();
  return c.json(renderPassEmail({ name: 'Asha Patel', eventName: row?.value ?? '', passUrl: passUrl(c.req.url, 'sample-pass-token-0000'), code: regCode(123) }));
});

export default mail;

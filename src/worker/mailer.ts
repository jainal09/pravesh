// Endpoints for the "Conference Mailer" Google Sheet (mailer/Code.gs). The sheet runs under the
// organiser's own Google account and sends each pass email from there; it only asks this Worker
// who still needs one and tells it who was sent. Auth is a bearer key (MAILER_KEY secret).

import { Hono } from 'hono';
import type { AppEnv } from './env';
import type { MailerPending } from '../shared/api';
import { regCode } from '../shared/core';
import { readJson } from './db';
import { passUrl } from './pass';
import { HttpError, clampInt } from './util';
import { HELD } from './admin/upload';

const enc = new TextEncoder();

/** Constant-time comparison of two secrets (hashed first so the lengths match). */
async function sameSecret(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([a, b].map((s) => crypto.subtle.digest('SHA-256', enc.encode(s))));
  return crypto.subtle.timingSafeEqual(x, y);
}

/** sent_at from the sheet: epoch ms or an ISO string. Anything odd (or far off) becomes now. */
export function sentAt(v: unknown, now: number): number {
  const t = typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isFinite(t) && t > now - 30 * 86_400_000 && t < now + 10 * 60_000 ? Math.trunc(t) : now;
}

const setMeta = (db: D1Database, key: string, value: string) =>
  db.prepare('INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(key, value);

const mailer = new Hono<AppEnv>();

mailer.use('*', async (c, next) => {
  const key = c.env.MAILER_KEY;
  if (!key) return c.json({ error: 'The mailer is switched off on the check-in site (MAILER_KEY is not set).' }, 503);
  const got = /^Bearer\s+(\S+)\s*$/i.exec(c.req.header('authorization') ?? '')?.[1] ?? '';
  if (!got || !(await sameSecret(got, key))) return c.json({ error: 'Wrong API key.' }, 401);
  c.header('cache-control', 'no-store');
  await next();
});

/** Who still needs their pass email, oldest registrations first. Walks the emailed_at index. */
mailer.get('/pending', async (c) => {
  const limit = clampInt(c.req.query('limit'), 1, 500, 100);
  const db = c.env.DB;
  const [meta, rows] = await db.batch([
    db.prepare(
      `SELECT key, value FROM meta WHERE key IN ('event_name', 'attendees_total', 'attendees_emailed')
       UNION ALL SELECT 'no_email', COUNT(*) FROM attendees WHERE email = '' AND is_test = 0 AND cancelled_at IS NULL
       UNION ALL SELECT 'held', COUNT(*) FROM attendees a WHERE ${HELD()}`,
    ),
    // People without a usable address are left out until it is fixed, and new or changed ones until
    // an admin presses "Send new emails" (mail_hold).
    db.prepare("SELECT id, name, email, token, mail_round FROM attendees WHERE emailed_at IS NULL AND email != '' AND mail_hold = 0 AND is_test = 0 AND cancelled_at IS NULL ORDER BY id LIMIT ?1").bind(limit),
    setMeta(db, 'mailer_seen', String(Date.now())),
  ]);
  const m = Object.fromEntries((meta.results as { key: string; value: string }[]).map((r) => [r.key, r.value]));
  const people = (rows.results as { id: number; name: string; email: string; token: string; mail_round: number }[]).map((r) => ({
    id: r.id,
    name: r.name,
    email: r.email,
    link: passUrl(c.req.url, r.token),
    code: regCode(r.id),
    round: r.mail_round,
  }));
  return c.json<MailerPending>({
    eventName: m.event_name ?? '',
    remaining: Math.max((Number(m.attendees_total) || 0) - (Number(m.attendees_emailed) || 0) - (Number(m.no_email) || 0) - (Number(m.held) || 0), 0),
    people,
  });
});

/** Marks people as emailed. Safe to repeat: people already marked (or unknown ids) are skipped. */
mailer.post('/mark-sent', async (c) => {
  const b = await readJson(c.req);
  const ids = b.ids;
  if (!Array.isArray(ids) || ids.length > 500 || !ids.every((x) => Number.isSafeInteger(x) && (x as number) > 0)) {
    throw new HttpError(400, 'ids must be a list of up to 500 attendee ids.');
  }
  const unique = [...new Set(ids as number[])];
  if (!unique.length) return c.json({ marked: 0, skipped: 0 });
  const now = Date.now();
  const list = JSON.stringify(unique);
  const db = c.env.DB;
  const pending = 'emailed_at IS NULL AND id IN (SELECT value FROM json_each(?1))';
  const [, upd] = await db.batch([
    // Count before marking, so the counter moves by exactly the rows that change.
    db.prepare(`UPDATE meta SET value = CAST(value AS INTEGER) + (SELECT COUNT(*) FROM attendees WHERE ${pending}) WHERE key = 'attendees_emailed'`)
      .bind(list),
    db.prepare(`UPDATE attendees SET emailed_at = ?2, emailed_via = 'mailer' WHERE ${pending}`).bind(list, sentAt(b.sent_at, now)),
    setMeta(db, 'mailer_sent', String(now)),
  ]);
  const marked = upd.meta.changes ?? 0;
  return c.json({ marked, skipped: unique.length - marked });
});

export default mailer;

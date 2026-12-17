import { Hono } from 'hono';
import type { AppEnv } from './env';
import type { PassData, PassStatus } from '../shared/api';
import { KIND_BIT, isKind, isMeal, type Kind, type LastScan } from '../shared/core';
import { PASS_HTML } from './generated/pass-html';
import { parseJson } from './db';

const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;

const NOT_FOUND_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Pass not found</title>
<style>body{font:16px/1.5 system-ui,sans-serif;margin:0;padding:15vh 1.5rem;color:#1a1d24;text-align:center}h1{font-size:1.4rem}</style>
</head><body><h1>Pass not found</h1><p>Check the link in your email, or ask at the help desk.</p></body></html>`;

const CANCELLED_HTML = NOT_FOUND_HTML.replace('<title>Pass not found</title>', '<title>Pass cancelled</title>').replace(
  '<h1>Pass not found</h1><p>Check the link in your email, or ask at the help desk.</p>',
  '<h1>This pass has been cancelled</h1><p>If you think this is a mistake, ask at the help desk.</p>',
);

const passHeaders = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-robots-tag': 'noindex',
};

export const passUrl = (requestUrl: string, token: string) => `${new URL(requestUrl).origin}/p/${token}`;

const pass = new Hono<AppEnv>();

interface MealWindow { date: string; kind: string; for_kind: string | null; everyone_eligible: number }

/**
 * For each meal this person has on some days only, those dates ([] = on no day). A meal window can
 * be for quiz participants only (meals on the quiz day). Meals they have on every day are left out.
 */
export function mealDates(regs: number, windows: MealWindow[]): PassData['meals'] {
  const all = new Map<Kind, Set<string>>();
  const mine = new Map<Kind, Set<string>>();
  for (const w of windows) {
    if (!isKind(w.kind) || !isMeal(w.kind) || !(regs & KIND_BIT[w.kind])) continue;
    const k = w.kind;
    if (!all.has(k)) all.set(k, new Set());
    if (!mine.has(k)) mine.set(k, new Set());
    all.get(k)!.add(w.date);
    const need = isKind(w.for_kind) ? w.for_kind : k;
    if (w.everyone_eligible || regs & KIND_BIT[need]) mine.get(k)!.add(w.date);
  }
  const out: NonNullable<PassData['meals']> = {};
  for (const [k, days] of all) {
    const ok = mine.get(k)!;
    if (ok.size < days.size) out[k] = [...ok].sort();
  }
  return Object.keys(out).length ? out : undefined;
}

/** GET /p/:token: the whole pass page in one response, data inlined. */
pass.get('/p/:token', async (c) => {
  const token = c.req.param('token');
  if (!TOKEN_RE.test(token)) return new Response(NOT_FOUND_HTML, { status: 404, headers: passHeaders });
  const db = c.env.DB;
  const [att, meals] = await db.batch([
    db.prepare(
      `SELECT id, name, institution, reg_mask, is_test, cancelled_at, scan_v, last_scan, (SELECT value FROM meta WHERE key = 'event_name') AS event_name
       FROM attendees WHERE token = ?1`,
    ).bind(token),
    db.prepare(
      `SELECT d.date, c.kind, c.for_kind, c.everyone_eligible FROM checkpoints c JOIN event_days d ON d.id = c.day_id
       WHERE c.kind IN ('breakfast', 'morning_tea', 'lunch', 'high_tea') AND c.deleted_at IS NULL`,
    ),
  ]);
  const row = att.results[0] as
    | {
        id: number; name: string; institution: string | null; reg_mask: number; is_test: number; cancelled_at: number | null;
        scan_v: number; last_scan: string | null; event_name: string | null;
      }
    | undefined;
  if (!row) return new Response(NOT_FOUND_HTML, { status: 404, headers: passHeaders });
  if (row.cancelled_at) return new Response(CANCELLED_HTML, { status: 410, headers: passHeaders });

  const data: PassData = {
    token,
    test: row.is_test ? true : undefined,
    id: row.id,
    name: row.name,
    institution: row.institution?.trim() || null,
    regs: row.reg_mask,
    meals: mealDates(row.reg_mask, meals.results as unknown as MealWindow[]),
    eventName: row.event_name ?? '',
    passUrl: passUrl(c.req.url, token),
    v: row.scan_v,
    last: parseJson<LastScan | null>(row.last_scan, null),
  };
  // Inside <script type="application/json">, so "<" must not appear literally.
  const json = JSON.stringify(data).replace(/</g, '\\u003c');
  return new Response(PASS_HTML.replace('<!--DATA-->', () => json), { headers: passHeaders });
});

/** How often a held check looks again, and the longest it is held. */
const HOLD_STEP_MS = 1500;
const HOLD_MAX_S = 20;

/**
 * GET /api/pass/:token/status?v=&wait=: has the pass changed since version v? Just { v } when not.
 * With wait (seconds, at most 20) the answer is held until a scan changes the pass or the time is
 * up, so an open pass hears about a scan within a couple of seconds at about 3 requests a minute.
 */
pass.get('/api/pass/:token/status', async (c) => {
  const token = c.req.param('token');
  const read = () =>
    c.env.DB.prepare('SELECT scan_v, last_scan FROM attendees WHERE token = ?1')
      .bind(token)
      .first<{ scan_v: number; last_scan: string | null }>();
  let row = TOKEN_RE.test(token) ? await read() : null;
  const seen = c.req.query('v');
  const wait = Math.min(Math.max(Number(c.req.query('wait')) || 0, 0), HOLD_MAX_S) * 1000;
  const until = Date.now() + wait;
  while (row && seen === String(row.scan_v) && Date.now() + HOLD_STEP_MS <= until) {
    await new Promise((r) => setTimeout(r, HOLD_STEP_MS));
    row = await read();
  }
  c.header('cache-control', 'no-store');
  if (!row) return c.json({ error: 'Pass not found.' }, 404);
  const body: PassStatus =
    c.req.query('v') === String(row.scan_v) ? { v: row.scan_v } : { v: row.scan_v, last: parseJson<LastScan | null>(row.last_scan, null) };
  return c.json(body);
});

export default pass;

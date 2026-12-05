import { Hono } from 'hono';
import type { AppEnv } from './env';
import type { PassData, PassStatus } from '../shared/api';
import type { LastScan } from '../shared/core';
import { PASS_HTML } from './generated/pass-html';
import { parseJson } from './db';

const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;

const NOT_FOUND_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Pass not found</title>
<style>body{font:16px/1.5 system-ui,sans-serif;margin:0;padding:15vh 1.5rem;color:#1a1d24;text-align:center}h1{font-size:1.4rem}</style>
</head><body><h1>Pass not found</h1><p>Check the link in your email, or ask at the help desk.</p></body></html>`;

const passHeaders = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-robots-tag': 'noindex',
};

export const passUrl = (requestUrl: string, token: string) => `${new URL(requestUrl).origin}/p/${token}`;

const pass = new Hono<AppEnv>();

/** GET /p/:token: the whole pass page in one response, data inlined. */
pass.get('/p/:token', async (c) => {
  const token = c.req.param('token');
  const row = TOKEN_RE.test(token)
    ? await c.env.DB.prepare(
        `SELECT id, name, institution, reg_mask, scan_v, last_scan, (SELECT value FROM meta WHERE key = 'event_name') AS event_name
         FROM attendees WHERE token = ?1`,
      ).bind(token).first<{ id: number; name: string; institution: string | null; reg_mask: number; scan_v: number; last_scan: string | null; event_name: string | null }>()
    : null;
  if (!row) return new Response(NOT_FOUND_HTML, { status: 404, headers: passHeaders });

  const data: PassData = {
    token,
    id: row.id,
    name: row.name,
    institution: row.institution?.trim() || null,
    regs: row.reg_mask,
    eventName: row.event_name ?? '',
    passUrl: passUrl(c.req.url, token),
    v: row.scan_v,
    last: parseJson<LastScan | null>(row.last_scan, null),
  };
  // Inside <script type="application/json">, so "<" must not appear literally.
  const json = JSON.stringify(data).replace(/</g, '\\u003c');
  return new Response(PASS_HTML.replace('<!--DATA-->', () => json), { headers: passHeaders });
});

/** GET /api/pass/:token/status?v=: tiny poll; just { v } while nothing changed. */
pass.get('/api/pass/:token/status', async (c) => {
  const token = c.req.param('token');
  const row = TOKEN_RE.test(token)
    ? await c.env.DB.prepare('SELECT scan_v, last_scan FROM attendees WHERE token = ?1')
        .bind(token)
        .first<{ scan_v: number; last_scan: string | null }>()
    : null;
  c.header('cache-control', 'no-store');
  if (!row) return c.json({ error: 'Pass not found.' }, 404);
  const body: PassStatus =
    c.req.query('v') === String(row.scan_v) ? { v: row.scan_v } : { v: row.scan_v, last: parseJson<LastScan | null>(row.last_scan, null) };
  return c.json(body);
});

export default pass;

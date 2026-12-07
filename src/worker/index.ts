import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { AppEnv } from './env';
import { login, logout, sameOrigin } from './auth';
import { scan } from './checkin';
import { countHit, maybeFlush, usageKey } from './usage';
import { HttpError } from './util';
import admin from './admin';
import me from './admin/me';
import mailer from './mailer';
import manual from './manual';
import pass from './pass';

const NOT_FOUND_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Not found</title>
<style>body{font:16px/1.5 system-ui,sans-serif;margin:0;padding:15vh 1.5rem;color:#1a1d24;text-align:center}h1{font-size:1.4rem}a{color:#2a4977}</style>
</head><body><h1>Page not found</h1><p><a href="/">Go to the start page</a></p></body></html>`;

const app = new Hono<AppEnv>();

// Approximate usage for the dashboard panel, written to D1 in small batches after the response.
app.use('*', async (c, next) => {
  countHit(usageKey(c.req.method, c.req.path));
  await next();
  try {
    const ctx = c.executionCtx;
    maybeFlush(c.env.DB, (p) => ctx.waitUntil(p));
  } catch {
    // No execution context (unit tests calling app.fetch directly).
  }
});

app.use('/api/*', sameOrigin);

app.post('/api/login', login);
app.post('/api/logout', logout);
app.post('/api/scan', scan);
app.route('/api', me);
app.route('/api/manual', manual);
app.route('/api/mailer', mailer);
app.route('/api/admin', admin);
app.route('/', pass);

app.notFound((c) =>
  c.req.path.startsWith('/api/') ? c.json({ error: 'Not found.' }, 404) : c.html(NOT_FOUND_HTML, 404),
);

app.onError((err, c) => {
  if (err instanceof HttpError) return c.json({ error: err.message }, err.status as ContentfulStatusCode);
  console.error(`${c.req.method} ${c.req.path}`, err);
  return c.json({ error: 'Something went wrong. Try again.' }, 500);
});

export default { fetch: app.fetch };

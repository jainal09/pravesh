// Routes for any logged-in account (admin or volunteer), mounted at /api.

import { Hono, type Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { AppEnv } from '../env';
import type { CheckpointsResponse, Me } from '../../shared/api';
import { COOKIE, hashPassword, iterationsFor, verifyPassword } from '../auth';
import { CHECKPOINTS_SQL, DAYS_SQL, PRACTICE_SQL, logChange, practiceAt, practiceCp, readJson, toCheckpoint, toDay, userBatch, type CheckpointDbRow } from '../db';
import { HttpError } from '../util';
import { SCANNER_VERSION } from '../../shared/core';

const me = new Hono<AppEnv>();

me.get('/me', async (c) => {
  const { user, results } = await userBatch(c, [c.env.DB.prepare("SELECT value FROM meta WHERE key = 'event_name'")]);
  const eventName = (results[0].results[0] as { value?: string } | undefined)?.value ?? '';
  return c.json<Me>({ username: user.username, role: user.role, super: user.super, eventName });
});

me.post('/logout-all', async (c) => {
  const { user } = await userBatch(c, []);
  await c.env.DB.prepare('DELETE FROM sessions WHERE admin_id = ?1').bind(user.id).run();
  deleteCookie(c, COOKIE, { path: '/' });
  return c.json({ ok: true });
});

me.post('/me/password', async (c) => {
  const b = await readJson(c.req);
  const current = typeof b.current === 'string' ? b.current : '';
  const next = typeof b.next === 'string' ? b.next : '';
  if (next.length < 10 || next.length > 256) throw new HttpError(400, 'Use a new password of at least 10 characters.');
  const db = c.env.DB;
  const { user, results } = await userBatch(c, (sid) => [
    db.prepare('SELECT pass_hash, salt, iterations FROM admins WHERE id = (SELECT admin_id FROM sessions WHERE id = ?1)').bind(sid),
  ]);
  const row = results[0].results[0] as { pass_hash: string; salt: string; iterations: number } | undefined;
  if (next.trim().toLowerCase() === user.username.toLowerCase()) throw new HttpError(400, 'The password cannot be the username.');
  // 400 rather than 401: the session is fine, only the old password is wrong.
  if (!row || !(await verifyPassword(current, row))) throw new HttpError(400, 'Current password is wrong.');
  const h = await hashPassword(next, iterationsFor(c.env));
  await db.batch([
    db.prepare('UPDATE admins SET pass_hash = ?2, salt = ?3, iterations = ?4 WHERE id = ?1').bind(user.id, h.pass_hash, h.salt, h.iterations),
    // Other devices have to log in again with the new password.
    db.prepare('DELETE FROM sessions WHERE admin_id = ?1 AND id != ?2').bind(user.id, user.sessionId),
  ]);
  await logChange(db, user.username, 'Changed their own password');
  return c.json({ ok: true });
});

const RELOADED = 'pv_reloaded';

/**
 * A scanner page opened before the current SCANNER_VERSION: a page that is already open keeps its old code.
 * Its window list (on load, every 15 minutes, and when the phone wakes) is answered with "log in again";
 * the page then goes to the login page, which forwards a signed-in volunteer straight back to the new
 * scanner. Once per browser and version (a cookie), so a page that somehow comes back old never loops.
 * Only scanner pages (by their address), never a scan itself.
 */
function oldScannerPage(c: Context<AppEnv>): boolean {
  if (Number(c.req.header('x-pv-scanner') || 0) >= SCANNER_VERSION) return false;
  let page = '';
  try {
    page = new URL(c.req.header('referer') ?? '').pathname;
  } catch {
    return false;
  }
  if (!/^\/scan(\.html)?\/?$/.test(page) || getCookie(c, RELOADED) === String(SCANNER_VERSION)) return false;
  setCookie(c, RELOADED, String(SCANNER_VERSION), {
    httpOnly: true,
    secure: new URL(c.req.url).protocol === 'https:',
    sameSite: 'Lax',
    path: '/',
    maxAge: 30 * 86400,
  });
  return true;
}

me.get('/checkpoints', async (c) => {
  if (oldScannerPage(c)) {
    c.header('cache-control', 'no-store');
    return c.json({ error: 'The scanner was updated. Opening the new one.' }, 401);
  }
  const db = c.env.DB;
  const { results } = await userBatch(c, [db.prepare(DAYS_SQL), db.prepare(CHECKPOINTS_SQL), db.prepare(PRACTICE_SQL)]);
  c.header('cache-control', 'no-store');
  return c.json<CheckpointsResponse>({
    now: Date.now(),
    days: (results[0].results as Record<string, unknown>[]).map(toDay),
    checkpoints: (results[1].results as unknown as CheckpointDbRow[]).map(toCheckpoint),
    practiceAt: practiceAt(results[2]),
    practiceCp: practiceCp(results[2]),
  });
});

export default me;

// Admin and volunteer accounts. A password is either typed by the admin, or generated here and shown once.
// Everyone can see the list; only super admins can change it.

import { Hono } from 'hono';
import type { AppEnv } from '../env';
import type { Account, Role } from '../../shared/api';
import { hashPassword, iterationsFor, requireSuper } from '../auth';
import { idParam, isUniqueError, logChange, readJson } from '../db';
import { HttpError, newPassword, passwordProblem } from '../util';

const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{1,31}$/;
const isRole = (r: unknown): r is Role => r === 'admin' || r === 'volunteer';

const ACCOUNT_SQL = `SELECT a.id, a.username, a.role, a.super, a.disabled, a.created_at,
  (SELECT COUNT(*) FROM sessions s WHERE s.admin_id = a.id AND s.expires_at > ?1) AS sessions FROM admins a`;

const toAccount = (r: Record<string, unknown>): Account => ({
  id: r.id as number,
  username: r.username as string,
  role: r.role as Role,
  super: r.role === 'admin' && !!r.super,
  disabled: !!r.disabled,
  createdAt: r.created_at as number,
  sessions: (r.sessions as number) ?? 0,
});

const accounts = new Hono<AppEnv>();

accounts.get('/accounts', async (c) => {
  const { results } = await c.env.DB.prepare(`${ACCOUNT_SQL} ORDER BY a.username`).bind(Date.now()).all();
  c.header('cache-control', 'no-store');
  return c.json({ accounts: (results as Record<string, unknown>[]).map(toAccount) });
});

/** The password from the body (checked), or a random one when none was typed. */
function chosenPassword(b: Record<string, unknown>, username: string): { password: string; generated: boolean } {
  const typed = typeof b.password === 'string' ? b.password : '';
  if (!typed) return { password: newPassword(), generated: true };
  const problem = passwordProblem(typed, username);
  if (problem) throw new HttpError(400, problem);
  return { password: typed, generated: false };
}

accounts.post('/accounts', async (c) => {
  requireSuper(c);
  const b = await readJson(c.req);
  const username = typeof b.username === 'string' ? b.username.trim().toLowerCase() : '';
  if (!USERNAME_RE.test(username)) throw new HttpError(400, 'Usernames are 2-32 characters: a-z, 0-9, dot, dash, underscore.');
  const role = isRole(b.role) ? b.role : 'volunteer';
  const { password, generated } = chosenPassword(b, username);
  const h = await hashPassword(password, iterationsFor(c.env));
  try {
    const row = await c.env.DB.prepare(
      `INSERT INTO admins (username, pass_hash, salt, iterations, role, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       RETURNING id, username, role, disabled, created_at, 0 AS sessions`,
    ).bind(username, h.pass_hash, h.salt, h.iterations, role, Date.now()).first();
    await logChange(c.env.DB, c.get('user').username, `Added account ${username} (${role})${generated ? '' : ', with a password typed by hand'}`);
    // A typed password is not sent back: the admin already knows it.
    return c.json({ account: toAccount(row!), password: generated ? password : null });
  } catch (e) {
    if (isUniqueError(e)) throw new HttpError(409, 'That username is taken.');
    throw e;
  }
});

accounts.post('/accounts/:id/reset', async (c) => {
  requireSuper(c);
  const id = idParam(c.req.param('id'));
  const db = c.env.DB;
  const target = await db.prepare('SELECT username FROM admins WHERE id = ?1').bind(id).first<{ username: string }>();
  if (!target) throw new HttpError(404, 'Account not found.');
  const { password, generated } = chosenPassword(await readJson(c.req), target.username);
  const h = await hashPassword(password, iterationsFor(c.env));
  const [upd, , , who] = await db.batch([
    db.prepare('UPDATE admins SET pass_hash = ?2, salt = ?3, iterations = ?4 WHERE id = ?1').bind(id, h.pass_hash, h.salt, h.iterations),
    // Old sessions end (except the one doing the reset) and a login lockout is lifted.
    db.prepare('DELETE FROM sessions WHERE admin_id = ?1 AND id != ?2').bind(id, c.get('user').sessionId),
    db.prepare("DELETE FROM login_attempts WHERE key = 'u:' || (SELECT username FROM admins WHERE id = ?1)").bind(id),
    db.prepare('SELECT username FROM admins WHERE id = ?1').bind(id),
  ]);
  if (!upd.meta.changes) throw new HttpError(404, 'Account not found.');
  await logChange(db, c.get('user').username, `New password for ${(who.results[0] as { username: string }).username}${generated ? '' : ' (typed by hand)'}`);
  return c.json({ password: generated ? password : null });
});

accounts.put('/accounts/:id', async (c) => {
  requireSuper(c);
  const id = idParam(c.req.param('id'));
  const b = await readJson(c.req);
  const role = b.role === undefined ? null : isRole(b.role) ? b.role : undefined;
  if (role === undefined) throw new HttpError(400, 'Role must be admin or volunteer.');
  const disabled = typeof b.disabled === 'boolean' ? b.disabled : null;
  // Super admin is for admins: a volunteer never is one.
  const isSuper = typeof b.super === 'boolean' ? b.super : null;
  const me = c.get('user');
  if (id === me.id && (disabled === true || (role !== null && role !== me.role) || isSuper === false)) {
    throw new HttpError(400, 'You cannot disable your own account, change your own role or stop being a super admin.');
  }
  const db = c.env.DB;
  const now = Date.now();
  const [before, upd, , row] = await db.batch([
    db.prepare('SELECT role, super, disabled FROM admins WHERE id = ?1').bind(id),
    db.prepare(
      `UPDATE admins SET role = COALESCE(?2, role), disabled = COALESCE(?3, disabled),
         super = CASE WHEN COALESCE(?2, role) = 'admin' THEN COALESCE(?4, super) ELSE 0 END WHERE id = ?1`,
    ).bind(id, role, disabled === null ? null : disabled ? 1 : 0, isSuper === null ? null : isSuper ? 1 : 0),
    db.prepare('DELETE FROM sessions WHERE admin_id = ?1 AND ?2 = 1').bind(id, disabled ? 1 : 0),
    db.prepare(`${ACCOUNT_SQL} WHERE a.id = ?2`).bind(now, id),
  ]);
  if (!upd.meta.changes) throw new HttpError(404, 'Account not found.');
  const account = toAccount(row.results[0] as Record<string, unknown>);
  const was = before.results[0] as { role: Role; super: number; disabled: number };
  const parts = [
    was.role !== account.role ? `now ${account.role} (was ${was.role})` : '',
    !!was.super !== account.super ? (account.super ? 'made a super admin' : 'no longer a super admin') : '',
    !!was.disabled !== account.disabled ? (account.disabled ? 'disabled' : 'enabled again') : '',
  ].filter(Boolean);
  if (parts.length) await logChange(db, me.username, `Account ${account.username}: ${parts.join(', ')}`);
  return c.json({ account });
});

accounts.post('/accounts/:id/logout-all', async (c) => {
  requireSuper(c);
  const id = idParam(c.req.param('id'));
  const db = c.env.DB;
  const [who] = await db.batch([
    db.prepare('SELECT username FROM admins WHERE id = ?1').bind(id),
    db.prepare('DELETE FROM sessions WHERE admin_id = ?1').bind(id),
  ]);
  const name = (who.results[0] as { username: string } | undefined)?.username;
  if (name) await logChange(db, c.get('user').username, `Logged ${name} out on every device`);
  return c.json({ ok: true });
});

accounts.delete('/accounts/:id', async (c) => {
  requireSuper(c);
  const id = idParam(c.req.param('id'));
  if (id === c.get('user').id) throw new HttpError(400, 'You cannot delete your own account.');
  const db = c.env.DB;
  const [who, , del] = await db.batch([
    db.prepare('SELECT username, role FROM admins WHERE id = ?1').bind(id),
    db.prepare('DELETE FROM sessions WHERE admin_id = ?1').bind(id),
    db.prepare('DELETE FROM admins WHERE id = ?1').bind(id),
  ]);
  if (!del.meta.changes) throw new HttpError(404, 'Account not found.');
  const gone = who.results[0] as { username: string; role: string };
  await logChange(db, c.get('user').username, `Deleted account ${gone.username} (${gone.role})`);
  return c.json({ ok: true });
});

export default accounts;

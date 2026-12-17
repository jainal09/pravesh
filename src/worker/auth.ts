import type { Context, MiddlewareHandler } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import type { AppEnv, AuthUser, Env, Role } from './env';
import { HttpError, b64, newToken, pbkdf2, safeEqual, sha256hex, unb64 } from './util';

export const COOKIE = 'pv_s';
const SESSION_MS = 3 * 24 * 3600_000; // covers a 2-3 day event
const LOGIN_WINDOW_MS = 15 * 60_000;
const MAX_FAILS_USER = 8;
const MAX_FAILS_IP = 30;

/** 50k iterations of PBKDF2-SHA256 is about 4-6 ms of CPU, inside the free plan's 10 ms. */
export const DEFAULT_ITERATIONS = 50_000;
export const iterationsFor = (env: Env) => {
  const n = parseInt(env.PBKDF2_ITERATIONS ?? '', 10);
  return Number.isFinite(n) && n >= 10_000 && n <= 100_000 ? n : DEFAULT_ITERATIONS;
};

export async function hashPassword(password: string, iterations: number) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(password, salt, iterations);
  return { pass_hash: b64(hash), salt: b64(salt), iterations };
}

export async function verifyPassword(password: string, row: { pass_hash: string; salt: string; iterations: number }) {
  const hash = await pbkdf2(password, unb64(row.salt), row.iterations);
  return safeEqual(hash, unb64(row.pass_hash));
}

/** SQL that resolves a session id to its admin. Reused inside larger batches (see scan). */
export const SESSION_SQL = `SELECT a.id, a.username, a.role, a.super FROM sessions s JOIN admins a ON a.id = s.admin_id
  WHERE s.id = ?1 AND s.expires_at > ?2 AND a.disabled = 0`;

export async function sessionIdFrom(c: Context<AppEnv>): Promise<string | null> {
  const raw = getCookie(c, COOKIE);
  return raw && raw.length >= 20 && raw.length <= 64 ? sha256hex(raw) : null;
}

export function userFromRow(row: Record<string, unknown> | null | undefined, sessionId: string): AuthUser | null {
  if (!row) return null;
  return { id: row.id as number, username: row.username as string, role: row.role as Role, super: row.role === 'admin' && !!row.super, sessionId };
}

export async function loadUser(c: Context<AppEnv>): Promise<AuthUser | null> {
  const sid = await sessionIdFrom(c);
  if (!sid) return null;
  const row = await c.env.DB.prepare(SESSION_SQL).bind(sid, Date.now()).first();
  return userFromRow(row, sid);
}

export const requireUser: MiddlewareHandler<AppEnv> = async (c, next) => {
  const user = await loadUser(c);
  if (!user) return c.json({ error: 'Please log in again.' }, 401);
  c.set('user', user);
  await next();
};

export const requireAdmin: MiddlewareHandler<AppEnv> = async (c, next) => {
  const user = c.get('user') ?? (await loadUser(c));
  if (!user) return c.json({ error: 'Please log in again.' }, 401);
  if (user.role !== 'admin') return c.json({ error: 'Admins only.' }, 403);
  c.set('user', user);
  await next();
};

/** Super admins only: deleting or restoring days and windows, deleting all data, managing other accounts. */
export function requireSuper(c: Context<AppEnv>): void {
  if (!c.get('user')?.super) throw new HttpError(403, 'Only a super admin can do this.');
}

/** CSRF: SameSite=Lax cookie plus an Origin check on every state-changing request. */
export const sameOrigin: MiddlewareHandler<AppEnv> = async (c, next) => {
  const m = c.req.method;
  // The mailer sheet is a server, not a browser: it sends no Origin and authenticates with a bearer
  // key that browsers never attach on their own, so cross-site forgery does not apply there.
  if (m !== 'GET' && m !== 'HEAD' && m !== 'OPTIONS' && !c.req.path.startsWith('/api/mailer/')) {
    const origin = c.req.header('origin');
    const site = c.req.header('sec-fetch-site');
    const self = new URL(c.req.url).origin;
    const ok = origin ? origin === self : site ? site === 'same-origin' : false;
    if (!ok) return c.json({ error: 'Cross-site request blocked.' }, 403);
  }
  await next();
};

function clientIp(c: Context<AppEnv>) {
  return c.req.header('cf-connecting-ip') ?? 'local';
}

export async function login(c: Context<AppEnv>) {
  const body = await c.req.json<{ username?: string; password?: string }>().catch(() => ({}) as Record<string, never>);
  const username = String(body.username ?? '').trim().toLowerCase();
  const password = String(body.password ?? '');
  if (!username || !password || username.length > 64 || password.length > 256) {
    return c.json({ error: 'Enter your username and password.' }, 400);
  }
  const db = c.env.DB;
  const now = Date.now();
  const keys = [`u:${username}`, `ip:${clientIp(c)}`];

  const [attempts, userRow, eventRow] = await db.batch([
    db.prepare('SELECT key, fails, first_at FROM login_attempts WHERE key IN (?1, ?2)').bind(keys[0], keys[1]),
    db.prepare('SELECT id, username, role, super, pass_hash, salt, iterations, disabled FROM admins WHERE username = ?1').bind(username),
    db.prepare("SELECT value FROM meta WHERE key = 'event_name'"),
  ]);
  for (const a of attempts.results as { key: string; fails: number; first_at: number }[]) {
    const limit = a.key.startsWith('u:') ? MAX_FAILS_USER : MAX_FAILS_IP;
    if (a.first_at > now - LOGIN_WINDOW_MS && a.fails >= limit) {
      const mins = Math.ceil((a.first_at + LOGIN_WINDOW_MS - now) / 60_000);
      return c.json({ error: `Too many attempts. Try again in ${mins} min.` }, 429);
    }
  }

  const row = userRow.results[0] as
    | { id: number; username: string; role: Role; super: number; pass_hash: string; salt: string; iterations: number; disabled: number }
    | undefined;
  // Always run the KDF so response time does not reveal whether the username exists.
  const ok = row
    ? await verifyPassword(password, row)
    : (await verifyPassword(password, { pass_hash: 'AAAA', salt: 'AAAAAAAAAAAAAAAAAAAAAA==', iterations: DEFAULT_ITERATIONS }), false);

  if (!row || !ok || row.disabled) {
    const cutoff = now - LOGIN_WINDOW_MS;
    const upsert = db.prepare(
      `INSERT INTO login_attempts (key, fails, first_at) VALUES (?1, 1, ?2)
       ON CONFLICT(key) DO UPDATE SET
         fails = CASE WHEN first_at < ?3 THEN 1 ELSE fails + 1 END,
         first_at = CASE WHEN first_at < ?3 THEN ?2 ELSE first_at END`,
    );
    await db.batch(keys.map((k) => upsert.bind(k, now, cutoff)));
    return c.json({ error: row?.disabled ? 'This account is disabled.' : 'Wrong username or password.' }, 401);
  }

  const token = newToken(32);
  const sid = await sha256hex(token);
  await db.batch([
    db.prepare('DELETE FROM login_attempts WHERE key = ?1').bind(keys[0]),
    db.prepare('DELETE FROM sessions WHERE admin_id = ?1 AND expires_at < ?2').bind(row.id, now),
    db.prepare('INSERT INTO sessions (id, admin_id, expires_at, created_at) VALUES (?1, ?2, ?3, ?4)').bind(sid, row.id, now + SESSION_MS, now),
  ]);
  setCookie(c, COOKIE, token, {
    httpOnly: true,
    secure: new URL(c.req.url).protocol === 'https:',
    sameSite: 'Lax',
    path: '/',
    maxAge: SESSION_MS / 1000,
  });
  const eventName = (eventRow.results[0] as { value?: string } | undefined)?.value ?? '';
  return c.json({ username: row.username, role: row.role, super: row.role === 'admin' && !!row.super, eventName });
}

export async function logout(c: Context<AppEnv>) {
  const sid = await sessionIdFrom(c);
  if (sid) await c.env.DB.prepare('DELETE FROM sessions WHERE id = ?1').bind(sid).run();
  deleteCookie(c, COOKIE, { path: '/' });
  return c.json({ ok: true });
}

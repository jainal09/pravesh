import { env } from 'cloudflare:test';
import { pbkdf2Sync, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Client, seedAccount } from './helpers';

describe('authentication (acceptance 10)', () => {
  it('stores passwords as salted PBKDF2 and logs in with an HttpOnly cookie', async () => {
    await seedAccount('asha', 'a long secret phrase');
    const row = await env.DB.prepare("SELECT pass_hash, salt, iterations FROM admins WHERE username = 'asha'")
      .first<{ pass_hash: string; salt: string; iterations: number }>();
    expect(row!.pass_hash).not.toContain('secret');
    expect(atob(row!.pass_hash)).toHaveLength(32);
    expect(atob(row!.salt)).toHaveLength(16);
    expect(row!.iterations).toBeGreaterThan(0);

    const c = new Client();
    const res = await c.req('POST', '/api/login', { username: 'Asha', password: 'a long secret phrase' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ username: 'asha', role: 'admin', super: true, eventName: 'QUIZCON' });
    const cookie = res.headers.get('set-cookie')!;
    expect(cookie).toMatch(/^pv_s=[A-Za-z0-9_-]{40,}/);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/Secure/i);
    expect(cookie).toMatch(/SameSite=Lax/i);

    // Only the SHA-256 of the cookie is stored.
    const raw = c.cookie.slice('pv_s='.length);
    const stored = await env.DB.prepare('SELECT id FROM sessions').all<{ id: string }>();
    expect(stored.results.map((s) => s.id)).not.toContain(raw);

    expect(await c.get('/api/me')).toEqual({ username: 'asha', role: 'admin', super: true, eventName: 'QUIZCON' });
    await c.post('/api/logout');
    await c.get('/api/me', 401);
  });

  it('accepts accounts hashed the way scripts/create-admin.mjs does it', async () => {
    const salt = randomBytes(16);
    const hash = pbkdf2Sync('made-by-cli-0001', salt, 50_000, 32, 'sha256');
    await env.DB.prepare(
      "INSERT INTO admins (username, pass_hash, salt, iterations, role, created_at) VALUES ('cli', ?1, ?2, 50000, 'admin', 0)",
    ).bind(hash.toString('base64'), salt.toString('base64')).run();
    const c = new Client();
    expect((await c.login('cli', 'made-by-cli-0001')).role).toBe('admin');
  });

  it('rejects a wrong password with 401', async () => {
    await seedAccount('ravi', 'right password here');
    const c = new Client();
    await c.post('/api/login', { username: 'ravi', password: 'wrong password' }, 401);
    await c.post('/api/login', { username: 'nobody', password: 'whatever' }, 401);
  });

  it('rate-limits repeated failures for a username with 429', async () => {
    await seedAccount('meera', 'right password here');
    const c = new Client();
    const ip = { 'cf-connecting-ip': '203.0.113.7' };
    for (let i = 0; i < 8; i++) {
      expect((await c.req('POST', '/api/login', { username: 'meera', password: `nope ${i}` }, ip)).status).toBe(401);
    }
    const res = await c.req('POST', '/api/login', { username: 'meera', password: 'right password here' }, ip);
    expect(res.status).toBe(429);
    expect(((await res.json()) as { error: string }).error).toMatch(/Too many attempts/);
  });

  it('has no sign-up route and keeps the API behind a session', async () => {
    const c = new Client();
    for (const path of ['/api/signup', '/api/register', '/api/users']) {
      expect((await c.req('POST', path, { username: 'x', password: 'y' })).status).toBe(404);
    }
    await c.post('/api/admin/accounts', { username: 'sneaky', role: 'admin' }, 401);
    await c.get('/api/admin/stats', 401);
    await c.get('/api/checkpoints', 401);
    await c.get('/api/manual/bootstrap', 401);
  });

  it('blocks cross-site state changes', async () => {
    await seedAccount('kiran', 'right password here');
    const c = new Client();
    const res = await c.req('POST', '/api/login', { username: 'kiran', password: 'right password here' }, { origin: 'https://evil.example' });
    expect(res.status).toBe(403);
  });

  it('keeps volunteers out of admin routes but lets them load checkpoints', async () => {
    await seedAccount('vol', 'volunteer password', 'volunteer');
    const c = new Client();
    await c.login('vol', 'volunteer password');
    await c.get('/api/admin/stats', 403);
    const cps = await c.get('/api/checkpoints');
    expect(cps).toMatchObject({ days: [], checkpoints: [] });
    expect(typeof cps.now).toBe('number');
  });
});

describe('accounts', () => {
  it('takes a password the admin types when creating or resetting an account', async () => {
    await seedAccount('chief', 'chief password here');
    const admin = new Client();
    await admin.login('chief', 'chief password here');

    await admin.post('/api/admin/accounts', { username: 'desk2', role: 'volunteer', password: 'short' }, 400);
    expect((await admin.post('/api/admin/accounts', { username: 'desk2', role: 'volunteer', password: 'desk2' }, 400)).error).toMatch(/at least 10/);
    expect((await admin.post('/api/admin/accounts', { username: 'desk2longer', role: 'volunteer', password: 'DESK2LONGER' }, 400)).error).toMatch(/cannot be the username/);
    const made = await admin.post('/api/admin/accounts', { username: 'desk2', role: 'volunteer', password: 'tea counter 2026' });
    expect(made.password).toBeNull(); // the admin typed it: not sent back
    const vol = new Client();
    await vol.login('desk2', 'tea counter 2026');

    const typed = await admin.post(`/api/admin/accounts/${made.account.id}/reset`, { password: 'lunch counter 2026' });
    expect(typed).toEqual({ password: null });
    await vol.get('/api/me', 401);
    await vol.post('/api/login', { username: 'desk2', password: 'tea counter 2026' }, 401);
    await vol.login('desk2', 'lunch counter 2026');
    await admin.post(`/api/admin/accounts/${made.account.id}/reset`, { password: 'tiny' }, 400);
    // Empty still means a random one, shown once.
    expect((await admin.post(`/api/admin/accounts/${made.account.id}/reset`, { password: '' })).password).toMatch(/^[a-z2-9]{4}(-[a-z2-9]{4}){3}$/);
    await admin.post('/api/admin/accounts/999999/reset', { password: 'whatever 12345' }, 404);
    expect((await admin.get('/api/admin/changes')).changes[1].what).toBe('New password for desk2 (typed by hand)');
  });

  it('creates, resets, disables and deletes accounts, but never yourself', async () => {
    await seedAccount('root', 'root password here');
    const admin = new Client();
    await admin.login('root', 'root password here');
    const me = (await admin.get('/api/admin/accounts')).accounts.find((a: { username: string }) => a.username === 'root');

    const created = await admin.post('/api/admin/accounts', { username: 'Gate1', role: 'volunteer' });
    expect(created.account).toMatchObject({ username: 'gate1', role: 'volunteer', disabled: false, sessions: 0 });
    expect(created.password).toMatch(/^[a-z2-9]{4}(-[a-z2-9]{4}){3}$/);
    await admin.post('/api/admin/accounts', { username: 'gate1', role: 'volunteer' }, 409);

    const vol = new Client();
    await vol.login('gate1', created.password);
    const list = await admin.get('/api/admin/accounts');
    expect(list.accounts.find((a: { username: string }) => a.username === 'gate1').sessions).toBe(1);

    const { password } = await admin.post(`/api/admin/accounts/${created.account.id}/reset`);
    await vol.get('/api/me', 401); // reset ends old sessions
    await vol.post('/api/login', { username: 'gate1', password: created.password }, 401);
    await vol.login('gate1', password);

    const upd = await admin.put(`/api/admin/accounts/${created.account.id}`, { disabled: true });
    expect(upd.account.disabled).toBe(true);
    await vol.get('/api/me', 401);
    await admin.put(`/api/admin/accounts/${created.account.id}`, { disabled: false, role: 'admin' });

    await admin.put(`/api/admin/accounts/${me.id}`, { disabled: true }, 400);
    await admin.put(`/api/admin/accounts/${me.id}`, { role: 'volunteer' }, 400);
    await admin.del(`/api/admin/accounts/${me.id}`, 400);
    await admin.del(`/api/admin/accounts/${created.account.id}`);
    await admin.del(`/api/admin/accounts/${created.account.id}`, 404);
  });

  it('changes your own password and logs out your other sessions', async () => {
    await seedAccount('lata', 'first password 123');
    const a = new Client();
    const b = new Client();
    await a.login('lata', 'first password 123');
    await b.login('lata', 'first password 123');
    await a.post('/api/me/password', { current: 'not it', next: 'second password 456' }, 400);
    await a.post('/api/me/password', { current: 'first password 123', next: 'short' }, 400);
    await a.post('/api/me/password', { current: 'first password 123', next: 'second password 456' });
    await a.get('/api/me');
    await b.get('/api/me', 401);
    await b.login('lata', 'second password 456');

    await a.post('/api/logout-all');
    await a.get('/api/me', 401);
    await b.get('/api/me', 401);
  });
});

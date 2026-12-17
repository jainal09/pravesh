import { SELF, env } from 'cloudflare:test';
import { expect } from 'vitest';
import type { Checkpoint, Day, ImportRow } from '../../src/shared/api';
import { KIND_BIT, todayIst, type Kind } from '../../src/shared/core';
import { hashPassword } from '../../src/worker/auth';

export const BASE = 'https://pravesh.test';

/** Inserts an account straight into D1 (there is no sign-up route). Low iterations keep tests fast. */
/** A test account. Admins are super admins unless `isSuper` is false. */
export async function seedAccount(username: string, password: string, role: 'admin' | 'volunteer' = 'admin', isSuper = true) {
  const h = await hashPassword(password, 1000);
  await env.DB.prepare(
    'INSERT INTO admins (username, pass_hash, salt, iterations, role, super, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)',
  ).bind(username, h.pass_hash, h.salt, h.iterations, role, role === 'admin' && isSuper ? 1 : 0, Date.now()).run();
}

/** A tiny browser: keeps the session cookie and sends a same-origin Origin header. */
export class Client {
  cookie = '';

  async req(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
    const h: Record<string, string> = { origin: BASE, ...headers };
    if (this.cookie) h.cookie = this.cookie;
    if (body !== undefined) h['content-type'] = 'application/json';
    const res = await SELF.fetch(BASE + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = res.headers.get('set-cookie');
    const m = set?.match(/pv_s=([^;]*)/);
    if (m) this.cookie = m[1] ? `pv_s=${m[1]}` : '';
    return res;
  }

  /** Request expecting `status` (200 by default); returns the parsed JSON body. */
  async json<T = any>(method: string, path: string, body?: unknown, status = 200): Promise<T> {
    const res = await this.req(method, path, body);
    const text = await res.text();
    expect(res.status, `${method} ${path}: ${text}`).toBe(status);
    return (text ? JSON.parse(text) : null) as T;
  }

  get = <T = any>(path: string, status = 200) => this.json<T>('GET', path, undefined, status);
  post = <T = any>(path: string, body: unknown = {}, status = 200) => this.json<T>('POST', path, body, status);
  put = <T = any>(path: string, body: unknown = {}, status = 200) => this.json<T>('PUT', path, body, status);
  del = <T = any>(path: string, status = 200) => this.json<T>('DELETE', path, undefined, status);

  async login(username: string, password: string) {
    return this.post('/api/login', { username, password });
  }
}

export async function adminClient(username = 'boss', password = 'correct horse battery'): Promise<Client> {
  await seedAccount(username, password, 'admin');
  const c = new Client();
  await c.login(username, password);
  return c;
}

export function person(i: number, regs: Kind[], extra: Record<string, string> = {}): ImportRow {
  const name = `Person ${String(i).padStart(3, '0')}`;
  const email = `person${i}@example.com`;
  return {
    email,
    name,
    phone: `90000${String(i).padStart(5, '0')}`,
    institution: 'Test College',
    regs: regs.reduce((m, k) => m | KIND_BIT[k], 0),
    raw: { 'Full name': name, 'Email address': email, Events: regs.join(', '), ...extra },
  };
}

/** Runs the same start -> rows (chunks of 100) -> finish flow as the admin import page. */
export async function importRows(c: Client, rows: ImportRow[], filename = 'registrations.xlsx') {
  const { uploadId } = await c.post('/api/admin/upload/start', {
    filename, total: rows.length, skipped: 0, invalid: 0,
    mapping: { fields: { name: { column: 'Full name', mode: 'text' }, email: { column: 'Email address', mode: 'text' } } },
  });
  let inserted = 0;
  let skipped = 0;
  for (let i = 0; i < rows.length; i += 100) {
    const r = await c.post('/api/admin/upload/rows', { uploadId, rows: rows.slice(i, i + 100) });
    inserted += r.inserted;
    skipped += r.skipped;
  }
  const { upload } = await c.post('/api/admin/upload/finish', { uploadId });
  return { uploadId, inserted, skipped, upload };
}

export const today = () => todayIst();
export const yesterday = () => todayIst(Date.now() - 86_400_000);

export async function createDay(c: Client, date = today(), label = 'Day 1'): Promise<Day> {
  return c.post('/api/admin/days', { date, label });
}

/** A window that is open right now (the whole IST day). */
export async function openWindow(c: Client, dayId: number, kind: Kind, everyone = false, label?: string): Promise<Checkpoint> {
  return c.post('/api/admin/checkpoints', { dayId, kind, label: label ?? kind, startTime: '00:00', endTime: '23:59', everyone });
}

export async function tokenOf(email: string): Promise<string> {
  const row = await env.DB.prepare('SELECT token FROM attendees WHERE email = ?1').bind(email).first<{ token: string }>();
  return row!.token;
}

export async function idOf(email: string): Promise<number> {
  const row = await env.DB.prepare('SELECT id FROM attendees WHERE email = ?1').bind(email).first<{ id: number }>();
  return row!.id;
}

let seq = 0;
export const uid = (p = 'id') => `${p}-${Date.now().toString(36)}-${(++seq).toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

/** Rejected scans are written after the response (waitUntil); poll until `check` passes. */
export async function eventually<T>(fn: () => Promise<T>, check: (v: T) => boolean, tries = 40): Promise<T> {
  let v = await fn();
  for (let i = 0; i < tries && !check(v); i++) {
    await new Promise((r) => setTimeout(r, 25));
    v = await fn();
  }
  return v;
}

export async function meta(key: string): Promise<string> {
  const row = await env.DB.prepare('SELECT value FROM meta WHERE key = ?1').bind(key).first<{ value: string }>();
  return row!.value;
}

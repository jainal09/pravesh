import { SELF, createExecutionContext, env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import type { EmailBatch, EmailSummary, MailerPending, RegistrantDetail, Stats } from '../../src/shared/api';
import worker from '../../src/worker/index';
import { BASE, Client, adminClient, idOf, importRows, meta, person, seedAccount, tokenOf } from './helpers';

const KEY = 'test-mailer-key-0123456789';
let admin: Client;

/** The sheet is a server: bearer key, no cookie, no Origin header. */
async function call<T = any>(method: string, path: string, body?: unknown, status = 200, key = KEY): Promise<T> {
  const headers: Record<string, string> = key ? { authorization: `Bearer ${key}` } : {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await SELF.fetch(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  expect(res.status, `${method} ${path}: ${text}`).toBe(status);
  return JSON.parse(text) as T;
}
const pending = (limit = 100) => call<MailerPending>('GET', `/api/mailer/pending?limit=${limit}`);
const markSent = (ids: unknown, sent_at?: unknown, status = 200) => call('POST', '/api/mailer/mark-sent', { ids, sent_at }, status);

beforeAll(async () => {
  admin = await adminClient();
  await importRows(admin, [1, 2, 3, 4, 5].map((i) => person(i, ['lunch'])));
  // New people wait for Send new emails before the sheet sees them.
  expect(await admin.post('/api/admin/email/release')).toEqual({ released: 5 });
});

describe('mailer API', () => {
  it('needs the right bearer key, and a session cookie is not enough', async () => {
    await call('GET', '/api/mailer/pending', undefined, 401, '');
    await call('GET', '/api/mailer/pending', undefined, 401, 'wrong-key');
    const res = await admin.req('GET', '/api/mailer/pending');
    expect(res.status).toBe(401);
  });

  it('is switched off (503) when MAILER_KEY is not set', async () => {
    const req = new Request(`${BASE}/api/mailer/pending`, { headers: { authorization: `Bearer ${KEY}` } });
    const res = await worker.fetch(req, { ...env, MAILER_KEY: '' }, createExecutionContext());
    expect(res.status).toBe(503);
  });

  it('lists people not yet emailed with their pass link and registration code, oldest first', async () => {
    const p = await pending(2);
    expect(p.eventName).toBe('QUIZCON');
    expect(p.remaining).toBe(5);
    expect(p.people).toHaveLength(2);
    const id1 = await idOf('person1@example.com');
    expect(p.people[0]).toEqual({
      id: id1, name: 'Person 001', email: 'person1@example.com',
      link: `${BASE}/p/${await tokenOf('person1@example.com')}`, code: `QC-${String(id1).padStart(4, '0')}`, round: 0,
    });
    expect(p.people[1].id).toBeGreaterThan(id1);
  });

  it('marks people as sent without an Origin header, idempotently, and never lists them again', async () => {
    const [a, b] = (await pending(2)).people.map((x) => x.id);
    const at = Date.now() - 60_000;
    expect(await markSent([a, b], new Date(at).toISOString())).toEqual({ marked: 2, skipped: 0 });
    expect(await markSent([a, b, a])).toEqual({ marked: 0, skipped: 2 }); // retry: nothing changes
    expect(await markSent([999999])).toEqual({ marked: 0, skipped: 1 });

    const p = await pending();
    expect(p.remaining).toBe(3);
    expect(p.people.map((x) => x.id)).not.toContain(a);
    expect(Number(await meta('attendees_emailed'))).toBe(2);
    expect((await admin.get<Stats>('/api/admin/stats')).emailed).toBe(2);
    const d = await admin.get<RegistrantDetail>(`/api/admin/registrants/${a}`);
    expect(d).toMatchObject({ emailedAt: at, emailedVia: 'mailer' });
  });

  it('uses the server time when sent_at is missing or odd', async () => {
    const [c] = (await pending(1)).people.map((x) => x.id);
    const before = Date.now();
    await markSent([c], 'next tuesday');
    const d = await admin.get<RegistrantDetail>(`/api/admin/registrants/${c}`);
    expect(d.emailedAt).toBeGreaterThanOrEqual(before);
  });

  it('rejects bad mark-sent bodies', async () => {
    await markSent('1,2', undefined, 400);
    await markSent([1, 'two'], undefined, 400);
    await markSent([0], undefined, 400);
    await markSent(Array.from({ length: 501 }, (_, i) => i + 1), undefined, 400);
    expect(await markSent([])).toEqual({ marked: 0, skipped: 0 });
  });

  it('"Send again" puts one person back in the queue with a new round', async () => {
    const id = await idOf('person1@example.com');
    const emailed = Number(await meta('attendees_emailed'));
    await admin.post(`/api/admin/registrants/${id}/resend`);
    expect(Number(await meta('attendees_emailed'))).toBe(emailed - 1);
    const again = (await pending()).people.find((x) => x.id === id);
    expect(again).toMatchObject({ round: 1 });
    const d = await admin.get<RegistrantDetail>(`/api/admin/registrants/${id}`);
    expect(d).toMatchObject({ emailedAt: null, emailedVia: null });

    // Resetting someone who was not emailed leaves the counter alone.
    await admin.post(`/api/admin/registrants/${id}/resend`);
    expect(Number(await meta('attendees_emailed'))).toBe(emailed - 1);
    await admin.post('/api/admin/registrants/999999/resend', {}, 404);

    await seedAccount('desk', 'volunteer password', 'volunteer');
    const vol = new Client();
    await vol.login('desk', 'volunteer password');
    await vol.post(`/api/admin/registrants/${id}/resend`, {}, 403);
  });

  it('shows the sheet’s status on the Email page', async () => {
    await pending(1);
    const s = await admin.get<EmailSummary>('/api/admin/email');
    expect(s.mailer.configured).toBe(true);
    expect(s.mailer.lastSeen).toBeGreaterThan(Date.now() - 10_000);
    expect(s.mailer.lastSent).toBeGreaterThan(Date.now() - 10_000);
  });

  it('a CSV batch marked as emailed is recorded as mail merge, and the sheet skips those people', async () => {
    const { batch } = await admin.post<{ batch: EmailBatch }>('/api/admin/email/batches', { scope: 'new' });
    await admin.post(`/api/admin/email/batches/${batch.id}/mark`);
    expect((await pending()).people).toEqual([]);
    const d = await admin.get<RegistrantDetail>(`/api/admin/registrants/${await idOf('person5@example.com')}`);
    expect(d.emailedVia).toBe('csv');
  });
});

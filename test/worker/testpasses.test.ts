// Test passes work like real ones at the scanner, the desk and on the pass, but never count.
import { SELF, env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Checkpoint, ManualSyncResponse, PassData, PersonRow, RegistrantPage, ScanResponse, Stats, TestPerson } from '../../src/shared/api';
import { KIND_BIT, todayIst } from '../../src/shared/core';
import { BASE, Client, adminClient, createDay, importRows, meta, openWindow, person, uid } from './helpers';

let admin: Client;
let lunch: Checkpoint;
let quizP: TestPerson;
let confP: TestPerson;
const ALL = 31;
const tokenOf = (p: TestPerson) => p.passUrl.split('/p/')[1];
const scan = (p: TestPerson, cp: Checkpoint) =>
  admin.post<ScanResponse>('/api/scan', { scanId: uid('scan'), token: tokenOf(p), checkpointId: cp.id, deviceId: 'phone-A', clientTime: Date.now() });
const list = async () => (await admin.get<{ people: TestPerson[] }>('/api/admin/test-people')).people;

beforeAll(async () => {
  admin = await adminClient();
  await importRows(admin, [person(1, ['conference', 'lunch'])]);
  await admin.post('/api/admin/email/release');
  const day = await createDay(admin);
  lunch = await openWindow(admin, day.id, 'lunch', false, 'Lunch');
  quizP = (await admin.post('/api/admin/test-people', { name: 'Test: Quiz + Conference', regs: ALL })).person;
  confP = (await admin.post('/api/admin/test-people', { name: 'Test: Only Conference', regs: KIND_BIT.conference | 28 })).person;
});

describe('test passes', () => {
  it('are created with a working pass marked as a test', async () => {
    expect(quizP).toMatchObject({ name: 'Test: Quiz + Conference', regs: ALL, checkins: [], attempts: 0 });
    const html = await (await SELF.fetch(`${BASE}/p/${tokenOf(quizP)}`)).text();
    const data = JSON.parse(html.match(/<script id="pv-data" type="application\/json">(.*?)<\/script>/s)![1]) as PassData;
    expect(data).toMatchObject({ test: true, name: 'Test: Quiz + Conference', regs: ALL });
    await admin.post('/api/admin/test-people', { name: 'x', regs: 0 }, 400);
    await admin.post('/api/admin/test-people', { name: '', regs: 1 }, 400);
  });

  it('check in and get turned away like real passes, without changing any count', async () => {
    expect((await scan(quizP, lunch)).result).toBe('ok');
    expect((await scan(quizP, lunch)).result).toBe('duplicate');
    const s = await admin.get<Stats>('/api/admin/stats');
    expect(s.total).toBe(1);
    expect(s.checkedInPeople).toBe(0);
    expect(s.windows.find((w) => w.id === lunch.id)).toMatchObject({ eligible: 1, ok: 0 });
    expect(s.recent[0]).toMatchObject({ name: 'Test: Quiz + Conference', test: true });
    const [q] = await list();
    expect(q.checkins.map((c) => c.kind)).toEqual(['lunch']);
    expect(q.attempts).toBe(1);
  });

  it('stay out of the registrants list, the import, the mailer and the exports', async () => {
    const page = await admin.get<RegistrantPage>('/api/admin/registrants');
    expect(page.rows.map((r) => r.name)).toEqual(['Person 001']);
    expect((await admin.get<RegistrantPage>('/api/admin/registrants?q=Test')).total).toBe(0);
    const { people } = await admin.get<{ people: PersonRow[] }>('/api/admin/upload/people');
    expect(people.map((p) => p[2])).toEqual(['Person 001']);
    const pending = await SELF.fetch(`${BASE}/api/mailer/pending`, { headers: { authorization: 'Bearer test-mailer-key-0123456789' } });
    expect(((await pending.json()) as { people: { name: string }[] }).people.map((p) => p.name)).toEqual(['Person 001']);
    const csv = await (await admin.req('GET', '/api/admin/export/checkins.csv')).text();
    expect(csv).not.toContain('Test:');
    const reg = await (await admin.req('GET', '/api/admin/export/registrations.csv')).text();
    expect(reg).not.toContain('Test:');
  });

  it('show up at the help desk', async () => {
    const boot = await admin.get<ManualSyncResponse>('/api/manual/bootstrap');
    expect(boot.attendees.map((a) => a[1])).toContain('Test: Only Conference');
  });

  it('a re-upload of the sheet leaves them alone and does not count them', async () => {
    await importRows(admin, [person(1, ['conference', 'lunch']), person(2, ['lunch'])]);
    expect(await meta('attendees_total')).toBe('2');
    expect(JSON.parse(await meta('reg_counts')).lunch).toBe(2);
    expect(JSON.parse(await meta('elig_counts')).lunch).toEqual({ '0': 2 });
    expect((await list()).length).toBe(2);
  });

  it('reset clears check-ins and turned-away scans, and the desk hears about it', async () => {
    const before = Date.now();
    const r = await admin.post('/api/admin/test-people/reset', { id: quizP.id });
    expect(r).toEqual({ reset: 1 });
    const [q] = await list();
    expect(q).toMatchObject({ checkins: [], attempts: 0 });
    const sync = await admin.post<ManualSyncResponse>('/api/manual/sync', { since: before, lastAttendeeId: 999, items: [] });
    expect(sync.checkins.filter((c) => c[1] === quizP.id).map((c) => c[3])).toEqual([2]); // undone
    expect((await scan(quizP, lunch)).result).toBe('ok'); // can check in again
    const pass = await (await SELF.fetch(`${BASE}/api/pass/${tokenOf(quizP)}/status`)).json<{ last: { r: string } }>();
    expect(pass.last.r).toBe('ok');
  });

  it('reset all, then delete', async () => {
    expect(await admin.post('/api/admin/test-people/reset', {})).toEqual({ reset: 2 });
    await admin.del(`/api/admin/test-people/${confP.id}`);
    await admin.del(`/api/admin/test-people/${confP.id}`, 404);
    expect((await list()).map((p) => p.name)).toEqual(['Test: Quiz + Conference']);
    // A real person cannot be deleted through this route.
    const real = await env.DB.prepare("SELECT id FROM attendees WHERE is_test = 0 LIMIT 1").first<{ id: number }>();
    await admin.del(`/api/admin/test-people/${real!.id}`, 404);
    await admin.post('/api/admin/test-people/reset', { id: real!.id }, 404);
  });
});

describe('the practice clock', () => {
  it('checks test passes (only them) as if it were the chosen time', async () => {
    // A day still to come (a fixed date stops working once the event is here).
    const day = await createDay(admin, todayIst(Date.now() + 30 * 86_400_000), 'Conference day');
    const later = await admin.post<Checkpoint>('/api/admin/checkpoints', {
      dayId: day.id, kind: 'lunch', label: 'Lunch', startTime: '12:45', endTime: '14:30', everyone: false,
    });
    const realToken = (await admin.get(`/api/admin/registrants/${(await env.DB.prepare('SELECT id FROM attendees WHERE is_test = 0 LIMIT 1').first<{ id: number }>())!.id}`)).token;
    const scanReal = () => admin.post<ScanResponse>('/api/scan', { scanId: uid('s'), token: realToken, checkpointId: later.id, deviceId: 'd', clientTime: Date.now() });
    // Off: a test pass is like a real one.
    expect((await scan(quizP, later)).result).toBe('no_window');
    const at = later.start + 30 * 60_000;
    expect(await admin.put('/api/admin/practice', { at, cp: later.id })).toEqual({ at, cp: later.id });
    // The chosen window is remembered: two windows can share a time.
    expect(await admin.get('/api/checkpoints')).toMatchObject({ practiceAt: at, practiceCp: later.id });
    expect((await scan(quizP, later)).result).toBe('ok');
    expect((await scan(quizP, later)).result).toBe('duplicate');
    expect((await scanReal()).result).toBe('no_window');
    const desk = await admin.get<ManualSyncResponse>('/api/manual/bootstrap');
    expect(desk.practiceAt).toBe(at);
    expect(desk.attendees.find((a) => a[0] === quizP.id)?.[6]).toBe(2);
    // A laptop that already has everyone gets the test passes again when the clock changes.
    await env.DB.prepare('UPDATE attendees SET updated_at = 0').run();
    const since = Date.now();
    await new Promise((r) => setTimeout(r, 10));
    await admin.put('/api/admin/practice', { at: at + 60_000 });
    const sync = await admin.post<ManualSyncResponse>('/api/manual/sync', { since, lastAttendeeId: 99999, items: [] });
    expect(sync.attendees.map((a) => [a[0], a[6]])).toEqual([[quizP.id, 2]]);
    expect(sync.practiceAt).toBe(at + 60_000);
    await admin.put('/api/admin/practice', { at });
    await admin.put('/api/admin/practice', { at: null });
    expect(await admin.get('/api/checkpoints')).toMatchObject({ practiceAt: null, practiceCp: null });

    // Left on overnight, it turns itself off: it only counts on the (IST) day it was turned on.
    await admin.put('/api/admin/practice', { at, cp: later.id });
    expect((await admin.get('/api/checkpoints')).practiceAt).toBe(at);
    await env.DB.prepare("UPDATE meta SET value = ?1 WHERE key = 'practice_set'").bind(String(Date.now() - 86_400_000)).run();
    expect(await admin.get('/api/checkpoints')).toMatchObject({ practiceAt: null, practiceCp: null });
    await admin.put('/api/admin/practice', { at: null });
    await admin.post('/api/admin/test-people/reset', { id: quizP.id });
    expect((await scan(quizP, later)).result).toBe('no_window');
  });
});

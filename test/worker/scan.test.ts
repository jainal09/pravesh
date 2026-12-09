import { SELF } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Checkpoint, PassData, RegistrantDetail, RegistrantPage, ScanResponse, Stats } from '../../src/shared/api';
import {
  BASE, Client, adminClient, createDay, eventually, idOf, importRows, meta, openWindow, person, seedAccount, tokenOf, uid, yesterday,
} from './helpers';

let admin: Client;
let scanner: Client;
let lunch: Checkpoint;
let quiz: Checkpoint;
let tea: Checkpoint;
let t1: string; // lunch + quiz
let t2: string; // lunch only
const scanBody = (token: string, cp: Checkpoint, scanId = uid('scan')) => ({ scanId, token, checkpointId: cp.id, deviceId: 'phone-A', clientTime: Date.now() });

beforeAll(async () => {
  admin = await adminClient();
  await seedAccount('gate', 'volunteer password', 'volunteer');
  scanner = new Client();
  await scanner.login('gate', 'volunteer password');
  await importRows(admin, [
    person(1, ['lunch', 'quiz'], { Note: '</script><b>hi</b>' }),
    person(2, ['lunch']),
    person(3, []),
    person(4, ['lunch']),
  ]);
  const day = await createDay(admin);
  lunch = await openWindow(admin, day.id, 'lunch', false, 'Lunch');
  quiz = await openWindow(admin, day.id, 'quiz', false, 'Quiz');
  tea = await openWindow(admin, day.id, 'high_tea', true, 'High tea');
  t1 = await tokenOf('person1@example.com');
  t2 = await tokenOf('person2@example.com');
});

describe('scanner', () => {
  let firstAt = 0;

  it('accepts an eligible pass inside the window (acceptance 3)', async () => {
    const r = await scanner.post<ScanResponse>('/api/scan', scanBody(t1, lunch));
    expect(r).toMatchObject({ result: 'ok', name: 'Person 001', checkpointId: lunch.id, kind: 'lunch', label: 'Lunch' });
    firstAt = r.serverTime;
  });

  it('shows the duplicate with the original time and who scanned it (acceptance 4)', async () => {
    const r = await scanner.post<ScanResponse>('/api/scan', scanBody(t1, lunch));
    expect(r).toMatchObject({ result: 'duplicate', name: 'Person 001', at: firstAt, by: 'gate' });
  });

  it('rejects a checkpoint the person is not registered for (acceptance 5)', async () => {
    const r = await scanner.post<ScanResponse>('/api/scan', scanBody(t2, quiz));
    expect(r).toMatchObject({ result: 'not_eligible', name: 'Person 002', kind: 'quiz' });
    // "Everyone eligible" windows ignore registration.
    const tr = await scanner.post<ScanResponse>('/api/scan', scanBody(t2, tea));
    expect(tr.result).toBe('ok');
  });

  it('answers a retried scanId with the same result and records it once', async () => {
    const body = scanBody(t2, lunch);
    const a = await scanner.post<ScanResponse>('/api/scan', body);
    const b = await scanner.post<ScanResponse>('/api/scan', body);
    expect(a.result).toBe('ok');
    expect(b).toMatchObject({ result: 'ok', replay: true });
    const s = await admin.get<Stats>('/api/admin/stats');
    expect(s.windows.find((w) => w.id === lunch.id)!.ok).toBe(2);
  });

  it('says unknown for a token that is not a pass', async () => {
    const r = await scanner.post<ScanResponse>('/api/scan', scanBody('AAAAAAAAAAAAAAAAAAAAAA', lunch));
    expect(r.result).toBe('unknown');
    const junk = await scanner.post<ScanResponse>('/api/scan', scanBody('not a token at all!', lunch));
    expect(junk.result).toBe('unknown');
  });

  it('checks in by registration code typed in, with the same rules as a QR', async () => {
    const id4 = await idOf('person4@example.com');
    const id2 = await idOf('person2@example.com');
    const byCode = (code: number, cp: Checkpoint) => ({ scanId: uid('code'), code, checkpointId: cp.id, deviceId: 'phone-A', clientTime: Date.now() });
    const ok = await scanner.post<ScanResponse>('/api/scan', byCode(id4, lunch));
    expect(ok).toMatchObject({ result: 'ok', name: 'Person 004' });
    expect((await scanner.post<ScanResponse>('/api/scan', byCode(id4, lunch))).result).toBe('duplicate');
    expect((await scanner.post<ScanResponse>('/api/scan', byCode(id4, quiz))).result).toBe('not_eligible');
    // person 2 already went through lunch with the QR
    expect((await scanner.post<ScanResponse>('/api/scan', byCode(id2, lunch))).result).toBe('duplicate');
    expect((await scanner.post<ScanResponse>('/api/scan', byCode(999999, lunch))).result).toBe('unknown');
    await scanner.post('/api/scan', { ...byCode(0, lunch) }, 400);
    await scanner.post('/api/scan', { scanId: uid('code'), checkpointId: lunch.id }, 400);
  });

  it('returns 409 for a deleted checkpoint and 401 without a session', async () => {
    await scanner.post('/api/scan', { ...scanBody(t1, lunch), checkpointId: 999999 }, 409);
    await new Client().post('/api/scan', scanBody(t1, lunch), 401);
  });

  it('applies an edited window to the very next scan (acceptance 8)', async () => {
    const past = await createDay(admin, yesterday(), 'Day 0');
    const cp = await admin.post<Checkpoint>('/api/admin/checkpoints', {
      dayId: past.id, kind: 'conference', label: 'Conference', startTime: '09:00', endTime: '18:00', everyone: true,
    });
    const closed = await scanner.post<ScanResponse>('/api/scan', scanBody(t1, cp));
    expect(closed).toMatchObject({ result: 'no_window', start: cp.start, end: cp.end });

    const day = (await admin.get('/api/checkpoints')).days.find((d: { label: string }) => d.label === 'Day 1');
    const moved = await admin.put<Checkpoint>(`/api/admin/checkpoints/${cp.id}`, {
      dayId: day.id, kind: 'conference', label: 'Conference', startTime: '00:00', endTime: '23:59', everyone: true,
    });
    expect(moved.dayId).toBe(day.id);
    const open = await scanner.post<ScanResponse>('/api/scan', scanBody(t1, cp));
    expect(open.result).toBe('ok');
  });
});

describe('pass page', () => {
  it('serves the pass with its data inlined and "<" escaped', async () => {
    const res = await SELF.fetch(`${BASE}/p/${t1}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/text\/html/);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const html = await res.text();
    const m = html.match(/<script id="pv-data" type="application\/json">(.*?)<\/script>/s);
    expect(m).not.toBeNull();
    expect(m![1]).not.toContain('<');
    const data = JSON.parse(m![1]) as PassData;
    expect(data).toMatchObject({ token: t1, id: await idOf('person1@example.com'), name: 'Person 001', institution: 'Test College', regs: 9, eventName: 'QUIZCON', passUrl: `${BASE}/p/${t1}` });
    expect(data.v).toBeGreaterThan(0);
    expect(data.last).toMatchObject({ k: 'conference' });
  });

  it('returns a 404 page for an unknown token', async () => {
    const res = await SELF.fetch(`${BASE}/p/AAAAAAAAAAAAAAAAAAAAAA`);
    expect(res.status).toBe(404);
    expect(await res.text()).toContain('Pass not found');
  });

  it('status sends only { v } while nothing changed', async () => {
    const t3 = await tokenOf('person3@example.com');
    const s0 = await admin.get(`/api/pass/${t3}/status?v=0`);
    expect(s0).toEqual({ v: 0 });
    const fresh = await admin.get(`/api/pass/${t3}/status`);
    expect(fresh).toEqual({ v: 0, last: null });

    const ok = await scanner.post<ScanResponse>('/api/scan', scanBody(t3, tea));
    expect(ok.result).toBe('ok');
    const s1 = await admin.get(`/api/pass/${t3}/status?v=0`);
    expect(s1).toMatchObject({ v: 1, last: { r: 'ok', k: 'high_tea', l: 'High tea' } });
    expect(await admin.get(`/api/pass/${t3}/status?v=1`)).toEqual({ v: 1 });

    const res = await SELF.fetch(`${BASE}/api/pass/${t3}/status?v=1`);
    expect(res.headers.get('cache-control')).toBe('no-store');

    // A rejected scan bumps the version too (written just after the response).
    await scanner.post('/api/scan', scanBody(t3, tea));
    const s2 = await eventually(() => admin.get(`/api/pass/${t3}/status?v=1`), (s) => s.v === 2);
    expect(s2).toMatchObject({ v: 2, last: { r: 'duplicate', at: ok.serverTime } });

    await admin.get('/api/pass/AAAAAAAAAAAAAAAAAAAAAA/status', 404);
  });

  it('with wait, holds the answer until a scan changes the pass, or the time is up', async () => {
    const t4 = await tokenOf('person4@example.com');
    const { v } = await admin.get(`/api/pass/${t4}/status?v=-1`);
    // Nothing happens: answered after about the wait, with just { v }.
    let t0 = Date.now();
    expect(await admin.get(`/api/pass/${t4}/status?v=${v}&wait=2`)).toEqual({ v });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1400);
    // A scan while it waits: answered soon after, with the result.
    t0 = Date.now();
    const held = admin.get(`/api/pass/${t4}/status?v=${v}&wait=20`);
    await new Promise((r) => setTimeout(r, 300));
    expect((await scanner.post<ScanResponse>('/api/scan', scanBody(t4, tea))).result).toBe('ok');
    expect(await held).toMatchObject({ v: v + 1, last: { r: 'ok', k: 'high_tea' } });
    expect(Date.now() - t0).toBeLessThan(6000);
  });
});

describe('history and undo', () => {
  it('lists the ok check-in and the duplicate-error scan in the detail', async () => {
    const id = await idOf('person1@example.com');
    const d = await eventually(
      () => admin.get<RegistrantDetail>(`/api/admin/registrants/${id}`),
      (d) => d.history.some((h) => h.type === 'scan' && h.result === 'duplicate'),
    );
    const ok = d.history.find((h) => h.type === 'checkin' && h.checkpointId === lunch.id)!;
    expect(ok).toMatchObject({ result: 'ok', label: 'Lunch', source: 'scan', device: 'phone-A', by: 'gate' });
    const dup = d.history.find((h) => h.type === 'scan' && h.result === 'duplicate')!;
    expect(dup).toMatchObject({ label: 'Lunch', source: 'scan', by: 'gate', checkpointId: lunch.id });
    expect(dup.date).toBe(ok.date);
    // Newest first.
    expect(d.history.map((h) => h.at)).toEqual([...d.history.map((h) => h.at)].sort((a, b) => b - a));
  });

  it('records not-eligible and no-window attempts too', async () => {
    const id2 = await idOf('person2@example.com');
    const d = await eventually(
      () => admin.get<RegistrantDetail>(`/api/admin/registrants/${id2}`),
      (d) => d.history.some((h) => h.result === 'not_eligible'),
    );
    expect(d.history.find((h) => h.result === 'not_eligible')).toMatchObject({ type: 'scan', label: 'Quiz' });
  });

  it('the registrants list says what each person checked in for, by day', async () => {
    const list = await admin.get<RegistrantPage>('/api/admin/registrants?q=person1@');
    const p1 = list.rows[0];
    expect(p1.checkedIn).toBe(true);
    expect(p1.checkins.find((c) => c.kind === 'lunch')).toMatchObject({ label: 'Lunch', day: expect.any(String), at: expect.any(Number) });
    expect(p1.checkins.every((c) => c.day.length > 0)).toBe(true);
    // Person 3 is registered for nothing, so their only check-in is the open-to-everyone high tea.
    const p3 = (await admin.get<RegistrantPage>('/api/admin/registrants?q=person3@')).rows[0];
    expect(p3.checkins.map((c) => c.kind)).toEqual(['high_tea']);
  });

  it('undo frees the window, fixes the counters and is audited', async () => {
    const people = Number(await meta('people_checked_in'));
    const stats = await admin.get<Stats>('/api/admin/stats');
    const lunchOk = stats.windows.find((w) => w.id === lunch.id)!.ok;
    const id2 = await idOf('person2@example.com');
    let d = await admin.get<RegistrantDetail>(`/api/admin/registrants/${id2}`);
    const okLunch = d.history.find((h) => h.type === 'checkin' && h.checkpointId === lunch.id && h.result === 'ok')!;
    const okTea = d.history.find((h) => h.type === 'checkin' && h.checkpointId === tea.id && h.result === 'ok')!;

    await admin.post(`/api/admin/checkins/${okLunch.id}/undo`, { reason: 'Scanned the wrong pass' });
    const after = await admin.get<Stats>('/api/admin/stats');
    expect(after.windows.find((w) => w.id === lunch.id)!.ok).toBe(lunchOk - 1);
    expect(Number(await meta('people_checked_in'))).toBe(people); // still has high tea
    d = await admin.get<RegistrantDetail>(`/api/admin/registrants/${id2}`);
    expect(d.history.find((h) => h.id === okLunch.id)).toMatchObject({ result: 'undone', note: 'Scanned the wrong pass (undone by boss)' });

    // The person can now check in again.
    expect((await scanner.post<ScanResponse>('/api/scan', scanBody(t2, lunch))).result).toBe('ok');

    // Undoing every check-in clears "checked in".
    d = await admin.get<RegistrantDetail>(`/api/admin/registrants/${id2}`);
    for (const h of d.history.filter((h) => h.type === 'checkin' && h.result === 'ok')) {
      await admin.post(`/api/admin/checkins/${h.id}/undo`, { reason: 'test' });
    }
    expect(Number(await meta('people_checked_in'))).toBe(people - 1);
    const list = await admin.get(`/api/admin/registrants?q=person2@`);
    expect(list.rows[0].checkedIn).toBe(false);
    // Undo is idempotent; unknown ids are 404.
    await admin.post(`/api/admin/checkins/${okTea.id}/undo`, {});
    await admin.post('/api/admin/checkins/does-not-exist/undo', {}, 404);
    // Volunteers cannot undo.
    await scanner.post(`/api/admin/checkins/${okTea.id}/undo`, {}, 403);
  });

  it('shows recent check-ins on the dashboard and per window', async () => {
    const s = await admin.get<Stats>('/api/admin/stats');
    expect(s.recent.length).toBeGreaterThan(0);
    expect(s.recent[0]).toMatchObject({ source: 'scan', by: 'gate' });
    expect(s.recent.every((r) => typeof r.kind === 'string')).toBe(true);
    expect(s.recent.map((r) => r.time)).toEqual([...s.recent.map((r) => r.time)].sort((a, b) => b - a));
    const w = s.windows.find((x) => x.id === lunch.id)!;
    expect(w).toMatchObject({ kind: 'lunch', eligible: 3, everyone: false }); // people 1, 2 and 4
    expect(s.windows.find((x) => x.id === tea.id)!.eligible).toBe(4); // everyone
    const { recent } = await admin.get(`/api/admin/checkpoints/${lunch.id}/recent`);
    expect(recent.every((r: { checkpointId: number }) => r.checkpointId === lunch.id)).toBe(true);
    expect(recent.length).toBe(w.ok);
  });
});

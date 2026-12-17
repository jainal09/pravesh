import { SELF, env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Checkpoint, Day, ManualSyncResponse, Stats, DeletedWindows } from '../../src/shared/api';
import { fmtDay, istToUtc } from '../../src/shared/core';
import { BASE, Client, adminClient, createDay, idOf, importRows, meta, openWindow, person, tokenOf, today, uid } from './helpers';

let admin: Client;

beforeAll(async () => {
  admin = await adminClient();
});

describe('days and windows', () => {
  const D = '2030-01-10';
  let day: Day;

  it('creates a day and fills it from the default template, all eligibility from the sheet', async () => {
    // A date far from today, so the "open now" windows below never collide with it.
    day = await createDay(admin, D, '');
    expect(day).toMatchObject({ date: D, label: fmtDay(D) });
    expect(fmtDay(D)).toBe('Thu 10 Jan');
    await admin.post('/api/admin/days', { date: D, label: 'again' }, 409);
    await admin.post('/api/admin/days', { date: '10/12/2026' }, 400);

    const { checkpoints } = await admin.post<{ checkpoints: Checkpoint[] }>(`/api/admin/days/${day.id}/template`);
    expect(checkpoints.map((c) => [c.kind, c.label, c.everyone])).toEqual([
      ['breakfast', 'Breakfast', false],
      ['conference', 'Conference', false],
      ['quiz', 'Quiz', false],
      ['morning_tea', 'Morning tea', false],
      ['lunch', 'Lunch', false],
      ['high_tea', 'Evening tea', false],
    ]);
    const lunch = checkpoints.find((c) => c.kind === 'lunch')!;
    expect(lunch.start).toBe(istToUtc(D, '12:30'));
    expect(lunch.end).toBe(istToUtc(D, '14:30'));
    // Running it again adds nothing.
    expect((await admin.post(`/api/admin/days/${day.id}/template`)).checkpoints).toEqual([]);
    await admin.post('/api/admin/days/9999/template', {}, 404);

    const list = await admin.get('/api/checkpoints');
    expect(list.checkpoints).toHaveLength(6);
    expect(list.days).toEqual([day]);
  });

  it('adds only the windows picked for a day (e.g. no breakfast)', async () => {
    const d2 = await createDay(admin, '2030-01-11', 'Day 2');
    const { checkpoints } = await admin.post<{ checkpoints: Checkpoint[] }>(`/api/admin/days/${d2.id}/template`, {
      kinds: ['conference', 'lunch'],
    });
    expect(checkpoints.map((c) => c.kind)).toEqual(['conference', 'lunch']);
    await admin.post(`/api/admin/days/${d2.id}/template`, { kinds: [] }, 400);
    await admin.post(`/api/admin/days/${d2.id}/template`, { kinds: ['nope'] }, 400);
    // Adding the rest later skips what is already there.
    const more = await admin.post<{ checkpoints: Checkpoint[] }>(`/api/admin/days/${d2.id}/template`, { kinds: ['lunch', 'high_tea'] });
    expect(more.checkpoints.map((c) => c.kind)).toEqual(['high_tea']);
    await admin.del(`/api/admin/days/${d2.id}`);
  });

  it('validates and edits windows', async () => {
    const base = { dayId: day.id, kind: 'lunch', label: 'Lunch 2', startTime: '14:00', endTime: '13:00', everyone: false };
    await admin.post('/api/admin/checkpoints', base, 400);
    await admin.post('/api/admin/checkpoints', { ...base, endTime: '15:00', kind: 'dinner' }, 400);
    await admin.post('/api/admin/checkpoints', { ...base, endTime: '15:00', dayId: 9999 }, 400);
    const cp = await admin.post<Checkpoint>('/api/admin/checkpoints', { ...base, endTime: '15:00', label: '' });
    expect(cp).toMatchObject({ label: 'Lunch', kind: 'lunch', start: istToUtc(D, '14:00') });
    const upd = await admin.put<Checkpoint>(`/api/admin/checkpoints/${cp.id}`, { ...base, endTime: '15:30', everyone: true });
    expect(upd).toMatchObject({ id: cp.id, label: 'Lunch 2', everyone: true, end: istToUtc(D, '15:30') });
    await admin.put(`/api/admin/checkpoints/9999`, { ...base, endTime: '15:30' }, 404);
    await admin.del(`/api/admin/checkpoints/${cp.id}`);
    await admin.del(`/api/admin/checkpoints/${cp.id}`, 404);
    expect((await admin.put<Day>(`/api/admin/days/${day.id}`, { label: 'Day 1' })).label).toBe('Day 1');
  });

  it('deletes a day or window by hiding it: check-ins stay, stop counting, and come back on restore', async () => {
    await importRows(admin, [person(1, ['lunch'])]);
    const d = await createDay(admin, today(), 'Today');
    const cp = await openWindow(admin, d.id, 'lunch');
    const token = await tokenOf('person1@example.com');
    const p1 = await idOf('person1@example.com');
    const r = await admin.post('/api/scan', { scanId: uid('s'), token, checkpointId: cp.id, deviceId: 'p', clientTime: Date.now() });
    expect(r.result).toBe('ok');
    const checkedIn = async () => (await admin.get<Stats>('/api/admin/stats')).checkedInPeople;
    expect(await checkedIn()).toBe(1);

    // A window with check-ins can be deleted now; it is only hidden.
    await admin.del(`/api/admin/checkpoints/${cp.id}`);
    expect((await admin.get('/api/checkpoints')).checkpoints.map((c: Checkpoint) => c.id)).not.toContain(cp.id);
    expect((await admin.get<Stats>('/api/admin/stats')).windows.map((w) => w.id)).not.toContain(cp.id);
    expect(await checkedIn()).toBe(0);
    expect((await admin.get(`/api/admin/registrants/${p1}`)).history).toHaveLength(1); // the record is kept
    await admin.post('/api/scan', { scanId: uid('s'), token, checkpointId: cp.id, deviceId: 'p', clientTime: Date.now() }, 409);
    let gone = await admin.get<DeletedWindows>('/api/admin/deleted');
    expect(gone.windows.map((w) => [w.id, w.checkins])).toContainEqual([cp.id, 1]);
    await admin.del(`/api/admin/checkpoints/${cp.id}`, 404);

    await admin.post(`/api/admin/checkpoints/${cp.id}/restore`);
    expect((await admin.get('/api/checkpoints')).checkpoints.map((c: Checkpoint) => c.id)).toContain(cp.id);
    expect(await checkedIn()).toBe(1);

    // A day goes with its windows and comes back with them.
    await admin.del(`/api/admin/days/${d.id}`);
    expect((await admin.get('/api/checkpoints')).days.map((x: Day) => x.id)).not.toContain(d.id);
    expect(await checkedIn()).toBe(0);
    gone = await admin.get<DeletedWindows>('/api/admin/deleted');
    expect(gone.days.map((x) => [x.id, x.windows, x.checkins])).toContainEqual([d.id, 1, 1]);
    expect(gone.windows.map((w) => w.id)).not.toContain(cp.id); // listed with its day
    await admin.post(`/api/admin/checkpoints/${cp.id}/restore`, {}, 409); // restore the day instead
    await admin.post('/api/admin/days', { date: today(), label: 'Again' }, 409);
    await admin.post(`/api/admin/days/${d.id}/restore`);
    expect((await admin.get('/api/checkpoints')).checkpoints.map((c: Checkpoint) => c.id)).toContain(cp.id);
    expect(await checkedIn()).toBe(1);

    // An unused day goes the same way.
    await admin.del(`/api/admin/days/${day.id}`);
    expect((await admin.get('/api/checkpoints')).checkpoints.map((c: Checkpoint) => c.id)).toEqual([cp.id]);
    await admin.del(`/api/admin/days/${day.id}`, 404);
  });
});

describe('concurrent manual syncs', () => {
  it('still ends with the earliest check-in as the only winner', async () => {
    await importRows(admin, [person(2, ['lunch'])]);
    const p2 = await idOf('person2@example.com');
    const cps = (await admin.get('/api/checkpoints')).checkpoints as Checkpoint[];
    const lunch = cps.find((c) => c.kind === 'lunch')!;
    const t = Date.now() - 10_000;
    const late = { id: uid('m'), type: 'checkin', attendeeId: p2, checkpointId: lunch.id, clientTime: t + 1, deviceId: 'A' };
    const early = { id: uid('m'), type: 'checkin', attendeeId: p2, checkpointId: lunch.id, clientTime: t, deviceId: 'B' };
    const other = new Client();
    other.cookie = admin.cookie;
    const [ra, rb] = await Promise.all([
      admin.post<ManualSyncResponse>('/api/manual/sync', { since: 0, lastAttendeeId: 0, items: [late] }),
      other.post<ManualSyncResponse>('/api/manual/sync', { since: 0, lastAttendeeId: 0, items: [early] }),
    ]);
    expect(rb.results[0].status).toBe('ok');
    expect(['ok', 'duplicate_flagged']).toContain(ra.results[0].status);
    const rows = await env.DB.prepare('SELECT id, status FROM checkins WHERE attendee_id = ?1').bind(p2).all<{ id: string; status: string }>();
    expect(Object.fromEntries(rows.results.map((r) => [r.id, r.status]))).toEqual({ [early.id]: 'ok', [late.id]: 'duplicate_flagged' });
    const s = await admin.get<Stats>('/api/admin/stats');
    expect(s.windows.find((w) => w.id === lunch.id)!.ok).toBe(2);
  });
});

describe('settings, exports and purge', () => {
  it('changes the event name everywhere', async () => {
    expect(await admin.get('/api/admin/settings')).toEqual({ eventName: 'QUIZCON' });
    await admin.put('/api/admin/settings', { eventName: '' }, 400);
    expect(await admin.put('/api/admin/settings', { eventName: 'QUIZCON 2026' })).toEqual({ eventName: 'QUIZCON 2026' });
    expect((await admin.get('/api/me')).eventName).toBe('QUIZCON 2026');
  });

  it('exports registrations and check-ins as CSV', async () => {
    const reg = await (await admin.req('GET', '/api/admin/export/registrations.csv')).text();
    const lines = reg.replace(/^﻿/, '').trim().split('\r\n');
    expect(lines[0]).toBe('id,name,email,phone,institution,quiz,conference,breakfast,morning_tea,lunch,high_tea,pass_url,emailed_at,first_checkin_at,imported_at,upload_file,added,added_by,cancelled_at');
    expect(lines).toHaveLength(3);
    expect(lines.find((l) => l.includes('person1@'))).toContain(',,,,yes,,https://pravesh.test/p/');

    const chk = await (await admin.req('GET', '/api/admin/export/checkins.csv')).text();
    const rows = chk.replace(/^﻿/, '').trim().split('\r\n');
    expect(rows[0]).toBe('time,day,window,kind,name,email,type,result,source,device,admin,note,id');
    expect(rows.length).toBe(4); // one scan, two manual
    expect(rows.slice(1).every((r) => r.includes(',checkin,'))).toBe(true);
  });

  it('purges personal data but keeps accounts and windows', async () => {
    await admin.post('/api/admin/purge', { confirm: 'yes' }, 400);
    const before = (await admin.get('/api/checkpoints')).checkpoints.length;
    await admin.post('/api/admin/purge', { confirm: 'DELETE' });
    for (const t of ['attendees', 'checkins', 'scans', 'eligibility', 'uploads', 'email_batches']) {
      const n = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${t}`).first<{ n: number }>();
      expect(n!.n, t).toBe(0);
    }
    expect(await meta('attendees_total')).toBe('0');
    expect(await meta('people_checked_in')).toBe('0');
    expect(await meta('reg_counts')).toBe('{}');
    const s = await admin.get<Stats>('/api/admin/stats');
    expect(s.total).toBe(0);
    expect(s.windows).toHaveLength(before);
    expect(s.windows.every((w) => w.ok === 0)).toBe(true);
    await admin.get('/api/me');

    // Ids are not reused after a purge, so an open laptop's lastAttendeeId stays valid.
    await importRows(admin, [person(9, ['lunch'])]);
    expect(await idOf('person9@example.com')).toBeGreaterThan(2);
  });
});

describe('not found', () => {
  it('answers JSON under /api and a small page elsewhere', async () => {
    const api = await SELF.fetch(`${BASE}/api/admin/nope`, { headers: { cookie: admin.cookie } });
    expect(api.status).toBe(404);
    expect(await api.json()).toEqual({ error: 'Not found.' });
    const page = await SELF.fetch(`${BASE}/definitely/not/here`);
    expect(page.status).toBe(404);
    expect(page.headers.get('content-type')).toMatch(/text\/html/);
    expect(await page.text()).toContain('Page not found');
    await admin.get('/api/admin/registrants/abc', 404);
  });
});

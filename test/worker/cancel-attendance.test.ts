// Cancelling a registration, attendance lists, and windows for one sheet group (Junior / Senior quiz).
import { SELF } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import type {
  Checkpoint, ImportRow, ManualSyncResponse, MailerPending, RegistrantDetail, RegistrantPage, ScanResponse, Stats,
} from '../../src/shared/api';
import { KIND_BIT } from '../../src/shared/core';
import { BASE, Client, adminClient, createDay, meta, openWindow, uid } from './helpers';

const conf = KIND_BIT.conference | 28;
const quiz = conf | KIND_BIT.quiz;
const person = (i: number, regs: number, cat = ''): ImportRow => ({
  name: `Person ${i}`, email: `p${i}@x.in`, institution: i % 2 ? 'North College' : 'South College', regs,
  raw: { 'Participant Name': `Person ${i}`, 'Email Address': `p${i}@x.in`, 'Quiz Category': cat },
});

let c: Client;
let ids: number[];
let tokens: Map<number, string>;
let lunch: Checkpoint;
const scan = (id: number, cp: Checkpoint) =>
  c.post<ScanResponse>('/api/scan', { scanId: uid('s'), token: tokens.get(id), checkpointId: cp.id, deviceId: 'd', clientTime: Date.now() });

beforeAll(async () => {
  c = await adminClient();
  const { uploadId } = await c.post('/api/admin/upload/start', { filename: 'sheet.xlsx', total: 4, skipped: 0, invalid: 0, mapping: null });
  await c.post('/api/admin/upload/rows', {
    uploadId,
    rows: [person(1, quiz, 'Junior Quiz'), person(2, quiz, 'Senior Quiz'), person(3, conf), person(4, conf)],
  });
  await c.post('/api/admin/upload/finish', { uploadId });
  const page = await c.get<RegistrantPage>('/api/admin/registrants');
  ids = page.rows.map((r) => r.id);
  tokens = new Map();
  for (const id of ids) tokens.set(id, (await c.get<RegistrantDetail>(`/api/admin/registrants/${id}`)).token);
  const day = await createDay(c);
  lunch = await openWindow(c, day.id, 'lunch', false, 'Lunch');
});

describe('cancelling a registration', () => {
  it('stops the pass and leaves every count, and can be undone', async () => {
    const p4 = ids[3];
    await c.post(`/api/admin/registrants/${p4}/cancel`, { reason: 'Did not pay' });
    expect(await meta('attendees_total')).toBe('3');
    expect(JSON.parse(await meta('reg_counts')).conference).toBe(3);
    const s = await c.get<Stats>('/api/admin/stats');
    expect(s).toMatchObject({ total: 3, cancelled: 1 });
    expect(s.windows.find((w) => w.id === lunch.id)!.eligible).toBe(3);

    expect(await scan(p4, lunch)).toMatchObject({ result: 'cancelled', name: 'Person 4' });
    expect((await SELF.fetch(`${BASE}/p/${tokens.get(p4)}`)).status).toBe(410);
    const d = await c.get<RegistrantDetail>(`/api/admin/registrants/${p4}`);
    expect(d.cancelled).toMatchObject({ by: 'boss', note: 'Did not pay' });

    expect((await c.get<RegistrantPage>('/api/admin/registrants')).rows.map((r) => r.name)).not.toContain('Person 4');
    expect((await c.get<RegistrantPage>('/api/admin/registrants?status=cancelled')).rows.map((r) => [r.name, r.cancelled])).toEqual([['Person 4', true]]);
    const pending = await SELF.fetch(`${BASE}/api/mailer/pending`, { headers: { authorization: 'Bearer test-mailer-key-0123456789' } });
    expect(((await pending.json()) as MailerPending).people.map((p) => p.name)).not.toContain('Person 4');

    const desk = await c.get<ManualSyncResponse>('/api/manual/bootstrap');
    expect(desk.attendees.find((a) => a[0] === p4)?.[6]).toBe(1);

    await c.post(`/api/admin/registrants/${p4}/restore`, {});
    expect(await meta('attendees_total')).toBe('4');
    expect((await scan(p4, lunch)).result).toBe('ok');
    await c.post('/api/admin/registrants/99999/cancel', {}, 404);
  });
});

describe('attendance', () => {
  it('lists who checked in at a window, and downloads that list', async () => {
    expect((await scan(ids[0], lunch)).result).toBe('ok');
    const page = await c.get<RegistrantPage>(`/api/admin/registrants?at=${lunch.id}`);
    expect(page.rows.map((r) => r.name)).toEqual(['Person 1', 'Person 4']);
    const csv = await (await c.req('GET', `/api/admin/registrants.csv?at=${lunch.id}&college=North%20College`)).text();
    const lines = csv.trim().split(/\r?\n/);
    expect(lines[0]).toBe('code,name,email,phone,college,registered_for,checked_in_here_at,checked_in_for,added');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('Person 1');
  });

  it('exports one row per person and one column per window', async () => {
    const csv = await (await c.req('GET', '/api/admin/export/attendance.csv')).text();
    const [head, ...rows] = csv.trim().split(/\r?\n/);
    expect(head).toBe('code,name,college,email,phone,registered_for,Day 1: Lunch,windows_attended,added');
    expect(rows).toHaveLength(4);
    const p1 = rows.find((r) => r.includes('Person 1'))!;
    expect(p1).toMatch(/,\d\d:\d\d,1,sheet$/);
    expect(rows.find((r) => r.includes('Person 2'))).toMatch(/,,0,sheet$/);
  });
});

describe('a window for one sheet group', () => {
  it('lets in only that group of the registered people, and says so', async () => {
    const day2 = await c.get('/api/checkpoints');
    const junior = await c.post<Checkpoint>('/api/admin/checkpoints', {
      dayId: day2.days[0].id, kind: 'quiz', label: 'Junior quiz', startTime: '00:00', endTime: '23:59', everyone: false,
      forCol: 'Quiz Category', forVal: 'Junior Quiz',
    });
    expect(junior).toMatchObject({ forCol: 'Quiz Category', forVal: 'Junior Quiz' });
    expect((await scan(ids[0], junior)).result).toBe('ok');
    expect(await scan(ids[1], junior)).toMatchObject({ result: 'not_eligible', forVal: 'Junior Quiz' });
    expect(await scan(ids[2], junior)).toMatchObject({ result: 'not_eligible' }); // not in the quiz at all
    const s = await c.get<Stats>('/api/admin/stats');
    expect(s.windows.find((w) => w.id === junior.id)).toMatchObject({ eligible: 1, forCol: 'Quiz Category' });
    // The help desk gets each person's quiz category.
    const desk = await c.get<ManualSyncResponse>('/api/manual/bootstrap');
    expect(desk.attendees.find((a) => a[0] === ids[0])?.[7]).toEqual({ 'Quiz Category': 'Junior Quiz' });
  });
});

// The Data page's export with choices: one row per person or per record, days, who, columns, which records.
import { beforeAll, describe, expect, it } from 'vitest';
import { Client, adminClient, createDay, idOf, importRows, openWindow, person, today, tokenOf, uid, yesterday } from './helpers';

let c: Client;
let lunch: number;
let quiz: number;
let oldLunch: number;
let dayToday: number;

/** The CSV as rows of cells (no quoting in this data). */
async function csv(qs: string): Promise<string[][]> {
  const res = await c.req('GET', `/api/admin/export.csv?${qs}`);
  expect(res.status).toBe(200);
  return (await res.text()).replace(/^\uFEFF/, '').trim().split('\r\n').map((l) => l.split(','));
}
const count = async (qs: string) => (await c.get<{ rows: number }>(`/api/admin/export.csv?${qs}&count=1`)).rows;
const scan = (email: string, checkpointId: number) =>
  tokenOf(email).then((token) => c.post('/api/scan', { scanId: uid('s'), token, checkpointId, deviceId: 'gate', clientTime: Date.now() }));

beforeAll(async () => {
  c = await adminClient('exporter', 'correct horse battery');
  await importRows(c, [person(1, ['conference', 'lunch']), person(2, ['conference', 'lunch']), person(3, ['conference', 'lunch']), person(4, ['conference', 'lunch'])]);
  const d = await createDay(c, today(), 'Today');
  dayToday = d.id;
  lunch = (await openWindow(c, d.id, 'lunch')).id;
  quiz = (await openWindow(c, d.id, 'quiz')).id;
  const old = await createDay(c, yesterday(), 'Yesterday');
  oldLunch = (await openWindow(c, old.id, 'lunch')).id;
  expect((await scan('person1@example.com', lunch)).result).toBe('ok');
  expect((await scan('person2@example.com', lunch)).result).toBe('ok');
  expect((await scan('person2@example.com', lunch)).result).toBe('duplicate');
  expect((await scan('person3@example.com', quiz)).result).toBe('not_eligible');
  // Person 4 is cancelled.
  await c.post(`/api/admin/registrants/${await idOf('person4@example.com')}/cancel`, { reason: 'test' });
});

describe('export with choices', () => {
  it('one row per person: everyone, only those who checked in, or only those who did not', async () => {
    const all = await csv('layout=person&who=all&cols=contact,type');
    expect(all[0]).toEqual(['code', 'name', 'college', 'email', 'phone', 'registered_for', 'added']);
    expect(all.slice(1).map((r) => r[1])).toEqual(['Person 001', 'Person 002', 'Person 003']); // not the cancelled one
    expect(await count('layout=person&who=in')).toBe(2);
    expect((await csv('layout=person&who=out')).slice(1).map((r) => r[1])).toEqual(['Person 003']);
    expect(await count('layout=person&who=all&cancelled=1')).toBe(4);
  });

  it('times and a count per window, for the chosen days only', async () => {
    const rows = await csv(`layout=person&who=in&cols=times,count&days=${dayToday}`);
    expect(rows[0]).toEqual(['code', 'name', 'Today: lunch', 'Today: quiz', 'windows_attended']);
    expect(rows[1][2]).toMatch(/^\d\d:\d\d$/);
    expect(rows[1][4]).toBe('1');
    const rest = await csv(`layout=person&who=all&cols=times&days=${dayToday + 1}`);
    expect(rest[0]).toEqual(['code', 'name', 'Yesterday: lunch']);
    expect(oldLunch).toBeGreaterThan(0);
  });

  it('one row per record: successful check-ins only by default, the rest when asked for', async () => {
    const ok = await csv('layout=log');
    expect(ok.slice(1).map((r) => [r[5], r[7]])).toEqual([['Person 001', 'checked in'], ['Person 002', 'checked in']]);
    const away = await csv('layout=log&include=away');
    expect(away.slice(1).map((r) => [r[5], r[7]])).toEqual([['Person 003', 'turned away: not registered for it']]);
    expect((await csv('layout=log&include=dup')).slice(1).map((r) => r[7])).toEqual(['already checked in']);
    expect(await count('layout=log&include=ok,away,dup,undone')).toBe(4);
    expect(await count('layout=log&include=')).toBe(0);
  });

  it('leaves deleted windows out unless asked', async () => {
    await c.del(`/api/admin/checkpoints/${lunch}`);
    expect(await count('layout=log')).toBe(0);
    expect(await count('layout=log&deleted=1')).toBe(2);
    expect((await csv('layout=person&who=all&cols=times'))[0]).not.toContain('Today: lunch');
    await c.post(`/api/admin/checkpoints/${lunch}/restore`);
  });
});

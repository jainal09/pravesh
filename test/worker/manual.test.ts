import { beforeAll, describe, expect, it } from 'vitest';
import type {
  Checkpoint, DuplicateItem, ManualItem, ManualPull, ManualSyncResponse, RegistrantDetail, ScanResponse, Stats,
} from '../../src/shared/api';
import { KIND_BIT } from '../../src/shared/core';
import { Client, adminClient, createDay, idOf, importRows, meta, openWindow, person, seedAccount, tokenOf, uid } from './helpers';

let admin: Client;
let laptopA: Client;
let laptopB: Client;
let lunch: Checkpoint;
let quiz: Checkpoint;
let p1: number;
let p2: number;
let p3: number;

const item = (attendeeId: number, cp: Checkpoint, clientTime: number, deviceId: string, extra: Partial<ManualItem> = {}): ManualItem => ({
  id: uid('m'), type: 'checkin', attendeeId, checkpointId: cp.id, clientTime, deviceId, ...extra,
});
const sync = (c: Client, items: ManualItem[], since = 0, lastAttendeeId = 0) =>
  c.post<ManualSyncResponse>('/api/manual/sync', { since, lastAttendeeId, items });
const statusOf = (r: ManualSyncResponse, id: string) => r.results.find((x) => x.id === id)?.status;

beforeAll(async () => {
  admin = await adminClient();
  await seedAccount('deskA', 'laptop a password', 'volunteer');
  await seedAccount('deskB', 'laptop b password', 'volunteer');
  laptopA = new Client();
  laptopB = new Client();
  await laptopA.login('deskA', 'laptop a password');
  await laptopB.login('deskB', 'laptop b password');
  await importRows(admin, [person(1, ['lunch', 'quiz']), person(2, ['lunch']), person(3, ['lunch'])]);
  const day = await createDay(admin);
  lunch = await openWindow(admin, day.id, 'lunch', false, 'Lunch');
  quiz = await openWindow(admin, day.id, 'quiz', false, 'Quiz');
  [p1, p2, p3] = await Promise.all([1, 2, 3].map((i) => idOf(`person${i}@example.com`)));
});

describe('bootstrap', () => {
  it('downloads attendees, eligibility, check-ins and windows in compact rows', async () => {
    const b = await laptopA.get<ManualPull>('/api/manual/bootstrap');
    expect(b.full).toBe(true);
    expect(b.attendees).toHaveLength(3);
    expect(b.attendees.find((a) => a[0] === p1)).toEqual([p1, 'Person 001', 'person1@example.com', '9000000001', 'Test College', KIND_BIT.lunch | KIND_BIT.quiz]);
    expect(b.elig).toEqual([]);
    expect(b.checkins).toEqual([]);
    expect(b.days).toHaveLength(1);
    expect(b.checkpoints.map((c) => c.id).sort()).toEqual([lunch.id, quiz.id].sort());
    expect(b.serverTime).toBeGreaterThan(0);
  });
});

describe('two offline laptops (acceptance 7)', () => {
  const T0 = Date.now() - 60_000;
  let a: ManualItem;
  let b: ManualItem;

  it('first sync wins until an earlier check-in arrives, which then wins', async () => {
    a = item(p1, lunch, T0 + 5000, 'laptop-A'); // later, but syncs first
    b = item(p1, lunch, T0, 'laptop-B'); // earlier, syncs second
    const ra = await sync(laptopA, [a]);
    expect(statusOf(ra, a.id)).toBe('ok');
    expect(Number(await meta('people_checked_in'))).toBe(1);

    const rb = await sync(laptopB, [b]);
    expect(statusOf(rb, b.id)).toBe('ok');
    // The pull tells laptop B that A's check-in is now the flagged one.
    expect(rb.checkins.find((r) => r[0] === a.id)).toEqual([a.id, p1, lunch.id, 1, T0 + 5000, 1]);
    expect(rb.checkins.find((r) => r[0] === b.id)).toEqual([b.id, p1, lunch.id, 0, T0, 1]);

    const s = await admin.get<Stats>('/api/admin/stats');
    expect(s.windows.find((w) => w.id === lunch.id)!.ok).toBe(1);
    expect(s.checkedInPeople).toBe(1);
    expect(s.flagged).toBe(1);
  });

  it('lists the flagged duplicate with its winner on the dashboard', async () => {
    const { items } = await admin.get<{ items: DuplicateItem[] }>('/api/admin/duplicates');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: a.id, attendeeId: p1, name: 'Person 001', checkpointId: lunch.id, label: 'Lunch',
      at: T0 + 5000, source: 'manual', device: 'laptop-A', by: 'deskA', reviewedAt: null,
      winner: { id: b.id, at: T0, source: 'manual', device: 'laptop-B', by: 'deskB' },
    });
  });

  it('flags a later check-in straight away', async () => {
    const c = item(p1, lunch, T0 + 9000, 'laptop-C');
    const r = await sync(laptopA, [c]);
    expect(statusOf(r, c.id)).toBe('duplicate_flagged');
    const s = await admin.get<Stats>('/api/admin/stats');
    expect(s.windows.find((w) => w.id === lunch.id)!.ok).toBe(1);
    expect(s.flagged).toBe(2);
  });

  it('is idempotent when the same items are pushed again', async () => {
    const r = await sync(laptopA, [a, b]);
    expect(statusOf(r, a.id)).toBe('duplicate_flagged');
    expect(statusOf(r, b.id)).toBe('ok');
    const s = await admin.get<Stats>('/api/admin/stats');
    expect(s.windows.find((w) => w.id === lunch.id)!.ok).toBe(1);
    expect(s.checkedInPeople).toBe(1);
  });

  it('marks a flagged duplicate as reviewed', async () => {
    await admin.post(`/api/admin/checkins/${a.id}/review`);
    const { items } = await admin.get<{ items: DuplicateItem[] }>('/api/admin/duplicates');
    expect(items.find((i) => i.id === a.id)!.reviewedAt).toBeGreaterThan(0);
    expect((await admin.get<Stats>('/api/admin/stats')).flagged).toBe(1);
    await admin.post(`/api/admin/checkins/${b.id}/review`, {}, 404); // b is the winner, not flagged
  });

  it('makes a later QR scan for the same window a duplicate (acceptance 6)', async () => {
    const r = await laptopA.post<ScanResponse>('/api/scan', {
      scanId: uid('s'), token: await tokenOf('person1@example.com'), checkpointId: lunch.id, deviceId: 'phone', clientTime: Date.now(),
    });
    expect(r).toMatchObject({ result: 'duplicate', at: T0, by: 'deskB (manual check-in)' });
  });

  it('lets an earlier manual check-in take over from a scanner check-in', async () => {
    const t2 = await tokenOf('person2@example.com');
    const scanned = await laptopA.post<ScanResponse>('/api/scan', {
      scanId: uid('s'), token: t2, checkpointId: lunch.id, deviceId: 'phone', clientTime: Date.now(),
    });
    expect(scanned.result).toBe('ok');
    const early = item(p2, lunch, scanned.serverTime - 30_000, 'laptop-A');
    const r = await sync(laptopA, [early]);
    expect(statusOf(r, early.id)).toBe('ok');
    const d = await admin.get<RegistrantDetail>(`/api/admin/registrants/${p2}`);
    expect(d.history.filter((h) => h.type === 'checkin').map((h) => [h.source, h.result]).sort()).toEqual([
      ['manual', 'ok'], ['scan', 'duplicate_flagged'],
    ]);
    expect((await admin.get<Stats>('/api/admin/stats')).windows.find((w) => w.id === lunch.id)!.ok).toBe(2);
  });

  it('picks the earliest when one push holds several check-ins for the same window', async () => {
    const late = item(p3, lunch, T0 + 2000, 'laptop-A');
    const early = item(p3, lunch, T0 + 1000, 'laptop-A');
    const r = await sync(laptopA, [late, early]);
    expect(r.results.map((x) => x.id)).toEqual([late.id, early.id]); // input order
    expect(statusOf(r, early.id)).toBe('ok');
    expect(statusOf(r, late.id)).toBe('duplicate_flagged');
  });
});

describe('sync details', () => {
  it('records attempts in the history and rejects unknown people or windows', async () => {
    const attempt = item(p2, quiz, Date.now(), 'laptop-A', { type: 'attempt', result: 'not_eligible' });
    const ghost = item(999999, lunch, Date.now(), 'laptop-A');
    const noWindow = item(p1, { ...lunch, id: 999999 }, Date.now(), 'laptop-A');
    const bad = { id: 'bad-item-1', type: 'attempt', attendeeId: p1, checkpointId: lunch.id, clientTime: 1, deviceId: 'x' } as ManualItem;
    const r = await sync(laptopA, [attempt, ghost, noWindow, bad]);
    expect(r.results).toEqual([
      { id: attempt.id, status: 'recorded' },
      { id: ghost.id, status: 'rejected' },
      { id: noWindow.id, status: 'rejected' },
      { id: 'bad-item-1', status: 'rejected' },
    ]);
    expect(statusOf(await sync(laptopA, [attempt]), attempt.id)).toBe('recorded');
    const d = await admin.get<RegistrantDetail>(`/api/admin/registrants/${p2}`);
    expect(d.history.find((h) => h.id === attempt.id)).toMatchObject({
      type: 'scan', result: 'not_eligible', source: 'manual', device: 'laptop-A', by: 'deskA', label: 'Quiz',
    });
  });

  it('pulls only what changed since the last sync and new attendees', async () => {
    const first = await sync(laptopB, []);
    const quiet = await sync(laptopB, [], first.serverTime + 10_000, 3);
    expect(quiet.checkins).toEqual([]);
    expect(quiet.attendees).toEqual([]);
    expect(quiet.full).toBe(false);

    await importRows(admin, [person(4, ['quiz'])]);
    const p4 = await idOf('person4@example.com');
    const fresh = await sync(laptopB, [item(p4, quiz, Date.now(), 'laptop-B')], first.serverTime, Math.max(p1, p2, p3));
    expect(fresh.attendees.map((x) => x[0])).toEqual([p4]);
    expect(fresh.attendees[0][5]).toBe(KIND_BIT.quiz);
    expect(fresh.checkins.map((x) => x[1])).toContain(p4);
  });

  it('refuses more than 200 items', async () => {
    const many = Array.from({ length: 201 }, () => item(p1, lunch, Date.now(), 'x'));
    await laptopA.post('/api/manual/sync', { since: 0, lastAttendeeId: 0, items: many }, 400);
  });

  it('handles a full 200-item push in one request', async () => {
    const rows = Array.from({ length: 150 }, (_, i) => person(100 + i, ['lunch']));
    await importRows(admin, rows);
    const ids = await Promise.all(rows.map((r) => idOf(r.email)));
    const now = Date.now();
    const items = [
      ...ids.map((id, i) => item(id, lunch, now - i, 'laptop-A')),
      ...ids.slice(0, 50).map((id) => item(id, lunch, now + 1000, 'laptop-A')),
    ];
    const r = await sync(laptopA, items);
    expect(r.results.filter((x) => x.status === 'ok')).toHaveLength(150);
    expect(r.results.filter((x) => x.status === 'duplicate_flagged')).toHaveLength(50);
    const s = await admin.get<Stats>('/api/admin/stats');
    expect(s.windows.find((w) => w.id === lunch.id)!.ok).toBe(153);
  });
});

describe('a desk with data from before a wipe', () => {
  it('gets the data version, has old check-ins refused, and sees a new version after the wipe', async () => {
    const b = await laptopA.get<ManualPull>('/api/manual/bootstrap');
    expect(b.epoch).toBe('initial');
    // The same version: check-ins are taken as usual.
    const fine = item(p3, quiz, Date.now(), 'A');
    expect(statusOf(await laptopA.post<ManualSyncResponse>('/api/manual/sync', { since: 0, lastAttendeeId: 0, items: [fine], epoch: 'initial' }), fine.id)).not.toBe('rejected');

    // Purge (super admin) makes a new copy of the data.
    await admin.post('/api/admin/purge', { confirm: 'DELETE' });
    const after = await laptopA.get<ManualPull>('/api/manual/bootstrap');
    expect(after.epoch).not.toBe('initial');
    // A desk still on the old copy has its check-ins refused, and the reply carries the new version.
    const stale = item(p1, lunch, Date.now(), 'A');
    const r = await laptopA.post<ManualSyncResponse>('/api/manual/sync', { since: 0, lastAttendeeId: 0, items: [stale], epoch: 'initial' });
    expect(statusOf(r, stale.id)).toBe('rejected');
    expect(r.epoch).toBe(after.epoch);
  });
});

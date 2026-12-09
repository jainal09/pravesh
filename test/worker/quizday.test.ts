// Meals on the quiz day are for quiz participants only; on the conference day they are for everyone.
// A window can let in the people registered for another event (checkpoints.for_kind).
import { SELF } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Checkpoint, CheckpointsResponse, PassData, ScanResponse, Stats } from '../../src/shared/api';
import { todayIst } from '../../src/shared/core';
import { BASE, Client, adminClient, createDay, importRows, person, tokenOf, uid } from './helpers';

let admin: Client;
let quizDayLunch: Checkpoint;
let confDayLunch: Checkpoint;
let both: string; // Quiz + Conference
let confOnly: string; // Only Conference
const tomorrow = () => todayIst(Date.now() + 86_400_000);
const scan = (token: string, cp: Checkpoint) =>
  admin.post<ScanResponse>('/api/scan', { scanId: uid('scan'), token, checkpointId: cp.id, deviceId: 'phone-A', clientTime: Date.now() });

beforeAll(async () => {
  admin = await adminClient();
  await importRows(admin, [person(1, ['quiz', 'conference', 'breakfast', 'lunch', 'high_tea']), person(2, ['conference', 'breakfast', 'lunch', 'high_tea'])]);
  both = await tokenOf('person1@example.com');
  confOnly = await tokenOf('person2@example.com');
  const quizDay = await createDay(admin, todayIst(), 'Quiz day');
  const confDay = await createDay(admin, tomorrow(), 'Conference day');
  quizDayLunch = await admin.post('/api/admin/checkpoints', { dayId: quizDay.id, kind: 'lunch', label: 'Lunch', startTime: '00:00', endTime: '23:59', everyone: false, forKind: 'quiz' });
  confDayLunch = await admin.post('/api/admin/checkpoints', { dayId: confDay.id, kind: 'lunch', label: 'Lunch', startTime: '12:00', endTime: '14:00', everyone: false });
});

describe('a meal window for quiz participants only', () => {
  it('is saved and listed with who it lets in', async () => {
    expect(quizDayLunch.forKind).toBe('quiz');
    expect(confDayLunch.forKind).toBeNull();
    const { checkpoints } = await admin.get<CheckpointsResponse>('/api/checkpoints');
    expect(checkpoints.map((c) => c.forKind)).toEqual(['quiz', null]);
  });

  it('lets in Quiz + Conference and turns away Only Conference, saying why', async () => {
    expect((await scan(both, quizDayLunch)).result).toBe('ok');
    const r = await scan(confOnly, quizDayLunch);
    expect(r).toMatchObject({ result: 'not_eligible', forKind: 'quiz' });
  });

  it('counts only quiz participants as expected for it', async () => {
    const s = await admin.get<Stats>('/api/admin/stats');
    const w = s.windows.find((x) => x.id === quizDayLunch.id)!;
    expect(w).toMatchObject({ forKind: 'quiz', eligible: 1, ok: 1 });
    expect(s.windows.find((x) => x.id === confDayLunch.id)!.eligible).toBe(2);
  });

  it('tells Only Conference people on their pass which day their meals are', async () => {
    const page = async (t: string) => {
      const html = await (await SELF.fetch(`${BASE}/p/${t}`)).text();
      return JSON.parse(html.match(/<script id="pv-data" type="application\/json">(.*?)<\/script>/s)![1]) as PassData;
    };
    expect((await page(confOnly)).meals).toEqual({ lunch: [tomorrow()] });
    expect((await page(both)).meals).toBeUndefined();
  });

  it('can be switched back to the lunch registrants', async () => {
    const u = await admin.put<Checkpoint>(`/api/admin/checkpoints/${quizDayLunch.id}`, {
      dayId: quizDayLunch.dayId, kind: 'lunch', label: 'Lunch', startTime: '00:00', endTime: '23:59', everyone: false, forKind: null,
    });
    expect(u.forKind).toBeNull();
    expect((await scan(confOnly, quizDayLunch)).result).toBe('ok');
  });
});

describe('mealDates', () => {
  it('works per meal, and gives [] for a meal that is on the quiz day only', async () => {
    const { mealDates } = await import('../../src/worker/pass');
    const w = (date: string, kind: string, for_kind: string | null = null, everyone_eligible = 0) => ({ date, kind, for_kind, everyone_eligible });
    const windows = [
      w('2026-12-12', 'breakfast', 'quiz'), w('2026-12-12', 'lunch', 'quiz'), w('2026-12-13', 'lunch'),
      w('2026-12-13', 'high_tea', null, 1),
    ];
    const conf = 2 | 4 | 8 | 16;
    expect(mealDates(conf, windows)).toEqual({ breakfast: [], lunch: ['2026-12-13'] });
    expect(mealDates(conf | 1, windows)).toBeUndefined();
    expect(mealDates(2, windows)).toBeUndefined(); // no meals registered
  });
});

describe('tag lines', () => {
  it('shows the window’s tag line on the pass after a successful scan only', async () => {
    const day = await admin.get<CheckpointsResponse>('/api/checkpoints');
    const tea = await admin.post<Checkpoint>('/api/admin/checkpoints', {
      dayId: day.days[0].id, kind: 'high_tea', label: 'Morning tea', startTime: '00:00', endTime: '23:59', everyone: false,
      tagline: '  “A refreshing break to rejuvenate your mind.”  ',
    });
    expect(tea.tagline).toBe('A refreshing break to rejuvenate your mind.');
    expect((await scan(both, tea)).result).toBe('ok');
    const status = async (t: string) => (await (await SELF.fetch(`${BASE}/api/pass/${t}/status`)).json()) as { last: { r: string; q?: string } };
    expect((await status(both)).last).toMatchObject({ r: 'ok', q: 'A refreshing break to rejuvenate your mind.' });
    expect((await scan(both, tea)).result).toBe('duplicate');
    expect((await status(both)).last.q).toBeUndefined();
  });
});

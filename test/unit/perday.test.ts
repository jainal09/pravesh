import { describe, expect, it } from 'vitest';
import type { Day, WindowStat } from '../../src/shared/api';
import { eventDays, perDay } from '../../src/client/admin/perday';

const w = (dayId: number, date: string, kind: WindowStat['kind'], eligible: number): WindowStat => ({
  id: dayId * 10 + eligible, dayId, date, kind, label: kind, start: 0, end: 0, everyone: false, forKind: null, forCol: null, forVal: null, eligible, ok: 0,
});
const days = new Map<number, Day>([[1, { id: 1, date: '2026-12-12', label: 'Quiz day' }], [2, { id: 2, date: '2026-12-13', label: 'Conference day' }]]);
const registered = { quiz: 186, conference: 327, breakfast: 327, morning_tea: 327, lunch: 327, high_tea: 327 };

describe('expected people per day on the event cards', () => {
  it('lists each day when a day expects fewer than everyone registered', () => {
    const windows = [w(2, '2026-12-13', 'lunch', 327), w(1, '2026-12-12', 'lunch', 186), w(1, '2026-12-12', 'quiz', 186)];
    expect(perDay({ windows, registered }, 'lunch', days)).toBe('Quiz day: 186, Conference day: 327');
  });
  it('says nothing when every day expects everyone, or there are no windows', () => {
    const windows = [w(1, '2026-12-12', 'conference', 327), w(2, '2026-12-13', 'conference', 327)];
    expect(perDay({ windows, registered }, 'conference', days)).toBeNull();
    expect(perDay({ windows: [], registered }, 'lunch', days)).toBeNull();
  });
  it('names the days an event runs, in date order', () => {
    const windows = [w(2, '2026-12-13', 'lunch', 327), w(1, '2026-12-12', 'lunch', 186), w(2, '2026-12-13', 'high_tea', 327)];
    expect(eventDays({ windows }, 'lunch', days)).toEqual(['Quiz day', 'Conference day']);
    expect(eventDays({ windows }, 'high_tea', days)).toEqual(['Conference day']);
    expect(eventDays({ windows }, 'quiz', days)).toEqual([]);
  });
});

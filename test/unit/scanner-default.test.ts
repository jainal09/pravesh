import { describe, expect, it } from 'vitest';
import type { Checkpoint } from '../../src/shared/api';
import { startingCheckpoint as defaultCheckpoint } from '../../src/shared/core';

const H = 3600_000;
const T = Date.UTC(2026, 11, 18, 2, 15); // 07:45 IST
const cp = (id: number, kind: Checkpoint['kind'], start: number, end: number): Checkpoint => ({
  id, dayId: 1, kind, label: kind, start, end, everyone: false, forKind: null, forCol: null, forVal: null, tagline: null, pos: 0,
});
// Registration and breakfast open together; lunch later.
const breakfast = cp(1, 'breakfast', T, T + 1.5 * H);
const registration = cp(2, 'conference', T, T + 1.5 * H);
const lunch = cp(3, 'lunch', T + 5 * H, T + 6.75 * H);
const list = [breakfast, registration, lunch];

describe('the counter a scanner phone starts on', () => {
  it('asks when several counters are open, instead of guessing', () => {
    expect(defaultCheckpoint(list, T + 10 * 60_000)).toBeUndefined();
  });
  it('keeps the counter this phone chose, if it is open', () => {
    expect(defaultCheckpoint(list, T + 10 * 60_000, 2)).toBe(registration);
  });
  it('takes the only open counter', () => {
    expect(defaultCheckpoint(list, T + 5.5 * H)).toBe(lunch);
    expect(defaultCheckpoint(list, T + 5.5 * H, 1)).toBe(lunch); // breakfast, chosen earlier, is over
  });
  it('before opening, takes the next counter only when it opens alone', () => {
    expect(defaultCheckpoint(list, T - H)).toBeUndefined();
    expect(defaultCheckpoint(list, T + 3 * H)).toBe(lunch);
    expect(defaultCheckpoint(list, T - H, 1)).toBe(breakfast);
  });
});

import { describe, expect, it } from 'vitest';
import type { Checkpoint } from '../../src/shared/api';
import { scannerWindow, startingCheckpoint as defaultCheckpoint } from '../../src/shared/core';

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

describe('the window a scanner phone scans for (scannerWindow)', () => {
  // Organisers' order: Registration first, then Breakfast (both 07:45-09:15), then Lunch.
  const ordered = [registration, breakfast, lunch].map((c, pos) => ({ ...c, pos }));
  const [reg, bf, ln] = ordered;
  const at = (min: number) => T + min * 60_000;

  it('starts on the first open window in the organisers order', () => {
    expect(scannerWindow(ordered, at(15))).toBe(reg);
    expect(scannerWindow([bf, reg, ln].map((c, pos) => ({ ...c, pos })), at(15))?.id).toBe(bf.id);
  });
  it('keeps a window the volunteer chose until it ends, then picks again', () => {
    const chose = { id: bf.id, at: at(10) };
    expect(scannerWindow(ordered, at(15), chose)).toBe(bf);
    expect(scannerWindow(ordered, at(89), chose)).toBe(bf);
    // Breakfast ended at 09:15: the next window to open is Lunch.
    expect(scannerWindow(ordered, at(91), chose)).toBe(ln);
  });
  it('keeps a window chosen before it opens', () => {
    expect(scannerWindow(ordered, at(15), { id: ln.id, at: at(10) })).toBe(ln);
  });
  it('before anything opens, takes the next to open, first in order when several open together', () => {
    expect(scannerWindow(ordered, at(-60))).toBe(reg);
    expect(scannerWindow(ordered, at(120))).toBe(ln);
  });
  it('does not fight a window chosen after it had ended', () => {
    expect(scannerWindow(ordered, at(200), { id: bf.id, at: at(150) })).toBe(bf);
  });
  it('after the last window, stays on the one it had', () => {
    expect(scannerWindow(ordered, at(500), { id: ln.id, at: at(310) })).toBe(ln);
    expect(scannerWindow(ordered, at(500))).toBeUndefined();
  });
  it('forgets a window that was deleted', () => {
    expect(scannerWindow(ordered, at(15), { id: 999, at: at(10) })).toBe(reg);
  });
  it('handles an older phone that kept only the window id', () => {
    expect(scannerWindow(ordered, at(15), { id: bf.id, at: 0 })).toBe(bf);
    expect(scannerWindow(ordered, at(91), { id: bf.id, at: 0 })).toBe(ln);
  });
});

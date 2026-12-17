// Time boxes on the Windows page: what can be typed, and how times show in 12- and 24-hour form.
import { describe, expect, it } from 'vitest';
import { parseTime, showClock as showTime } from '../../src/shared/clock';

describe('parseTime', () => {
  it('reads 24-hour times in the usual ways', () => {
    expect(['9', '09', '930', '0930', '9:30', '9.30', '21:30', '00:00', '23:59'].map(parseTime)).toEqual([
      '09:00', '09:00', '09:30', '09:30', '09:30', '09:30', '21:30', '00:00', '23:59',
    ]);
  });

  it('reads am and pm, with 12 am as midnight and 12 pm as noon', () => {
    expect(['9pm', '9 PM', '9:30 pm', '9.30p', '12 am', '12:15 AM', '12pm', '12:45 pm', '1 a.m.'.replace(/\./g, '')].map(parseTime)).toEqual([
      '21:00', '21:00', '21:30', '21:30', '00:00', '00:15', '12:00', '12:45', '01:00',
    ]);
  });

  it('refuses anything that is not a time', () => {
    for (const t of ['', '24:00', '12:60', '13pm', '0am', 'noon', '9:3', '12345', 'ab']) expect(parseTime(t), t).toBeNull();
  });
});

describe('showTime', () => {
  it('shows 24-hour times as they are, or as 12-hour with AM and PM', () => {
    expect(showTime('13:05', '24')).toBe('13:05');
    expect(['00:00', '00:30', '09:05', '12:00', '12:45', '13:05', '23:59'].map((t) => showTime(t, '12'))).toEqual([
      '12:00 AM', '12:30 AM', '9:05 AM', '12:00 PM', '12:45 PM', '1:05 PM', '11:59 PM',
    ]);
  });

  it('reads back what it shows', () => {
    for (let n = 0; n < 1440; n += 5) {
      const t = `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;
      expect(parseTime(showTime(t, '12'))).toBe(t);
      expect(parseTime(showTime(t, '24'))).toBe(t);
    }
  });
});

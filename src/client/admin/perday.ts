// Expected people per day for an event, for the Overview's event cards. No DOM, so it runs in unit tests.

import { fmtDay, type Kind } from '../../shared/core';
import type { Day, Stats, WindowStat } from '../../shared/api';

/** A window's day as the organisers named it ("Quiz day"), or its date. */
export const dayOf = (w: Pick<WindowStat, 'dayId' | 'date'>, days: Map<number, Day>) => {
  const d = days.get(w.dayId);
  return d ? d.label : fmtDay(w.date);
};

/**
 * Expected people per day for one event, when that is not simply everyone registered for it:
 * "Quiz day 186, Conference day 327" (meals on the quiz day are for quiz participants only).
 */
export function perDay(s: Pick<Stats, 'windows' | 'registered'>, k: Kind, days: Map<number, Day>): string | null {
  const byDay = new Map<number, { date: string; label: string; n: number }>();
  for (const w of s.windows) {
    if (w.kind !== k) continue;
    const cur = byDay.get(w.dayId);
    if (!cur || w.eligible > cur.n) byDay.set(w.dayId, { date: w.date, label: dayOf(w, days), n: w.eligible });
  }
  const list = [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date));
  if (!list.some((d) => d.n !== (s.registered?.[k] ?? 0))) return null;
  return list.map((d) => `${d.label}: ${d.n.toLocaleString('en-IN')}`).join(', ');
}

/** The days an event has windows on, in date order: ["Conference day"]. Empty when it has none. */
export function eventDays(s: Pick<Stats, 'windows'>, k: Kind, days: Map<number, Day>): string[] {
  const byDay = new Map<number, { date: string; label: string }>();
  for (const w of s.windows) if (w.kind === k && !byDay.has(w.dayId)) byDay.set(w.dayId, { date: w.date, label: dayOf(w, days) });
  return [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date)).map((d) => d.label);
}

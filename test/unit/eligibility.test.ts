// The check-in rule shown on a person's page ("Eligibility by window"), which must match the scanner.
import { describe, expect, it } from 'vitest';
import { canCheckInAt, type Kind } from '../../src/shared/core';

const QUIZ_DAY = 2;
const win = (kind: Kind, extra: Partial<Parameters<typeof canCheckInAt>[0]> = {}) => ({
  kind, dayId: QUIZ_DAY, everyone: false, forKind: null, forCol: null, forVal: null, ...extra,
});
const regs = (...kinds: Kind[]) => kinds.map((kind) => ({ kind, day: 0 }));
// The meals come with every registration; only the quiz differs.
const conferenceOnly = regs('conference', 'breakfast', 'morning_tea', 'lunch', 'high_tea');
const quizToo = regs('quiz', 'conference', 'breakfast', 'morning_tea', 'lunch', 'high_tea');

describe('canCheckInAt', () => {
  it('keeps Conference-only people out of the quiz-day windows that ask for the quiz', () => {
    const quizReg = win('quiz');
    const breakfast = win('breakfast', { forKind: 'quiz' });
    const lunch = win('lunch', { forKind: 'quiz' });
    for (const w of [quizReg, breakfast, lunch]) {
      expect(canCheckInAt(w, conferenceOnly)).toBe(false);
      expect(canCheckInAt(w, quizToo)).toBe(true);
    }
  });

  it('lets in by the window’s own event when it does not ask for another, and anyone on an everyone window', () => {
    expect(canCheckInAt(win('breakfast'), conferenceOnly)).toBe(true);
    expect(canCheckInAt(win('quiz', { everyone: true }), [])).toBe(true);
  });

  it('counts a registration for that day only on that day', () => {
    const dayOnly = [{ kind: 'quiz' as Kind, day: QUIZ_DAY }];
    expect(canCheckInAt(win('quiz'), dayOnly)).toBe(true);
    expect(canCheckInAt(win('quiz', { dayId: 1 }), dayOnly)).toBe(false);
  });

  it('needs the sheet value for a window limited to one', () => {
    const junior = win('quiz', { forCol: 'Quiz Category', forVal: 'Junior Quiz' });
    expect(canCheckInAt(junior, quizToo, { 'Quiz Category': 'Junior Quiz' })).toBe(true);
    expect(canCheckInAt(junior, quizToo, { 'Quiz Category': 'Senior Quiz' })).toBe(false);
    expect(canCheckInAt(junior, quizToo)).toBe(false);
  });
});

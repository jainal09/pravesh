import { describe, expect, it } from 'vitest';
import type { AttendeeRow, Checkpoint, ManualItem, ManualSyncResponse } from '../../src/shared/api';
import { KIND_BIT, idFromCode, regCode, resultLine } from '../../src/shared/core';
import {
  addLocal, applyPlan, emptyState, evaluate, fillState, planPull, search, statusFor, toPerson, type Rec, type State,
} from '../../src/client/manual/model';

const T = Date.UTC(2026, 11, 10, 7, 30); // 13:00 IST

const people: AttendeeRow[] = [
  [1, 'Priya Sharma', 'priya@example.com', '+91 98765 43210', 'Govt Medical College', KIND_BIT.lunch | KIND_BIT.quiz],
  [2, 'José Álvarez', 'jose@example.com', '', 'Pramukhswami Medical College', KIND_BIT.conference],
  [3, 'Zoë Patel', 'zoe.p@example.com', '9000011111', '', 0],
  [4, 'Rahul Shah', 'rahul@example.com', '9123456789', 'Gujarat University', KIND_BIT.lunch],
  [12, 'Ananya Iyer', 'ananya@example.com', '', '', 0],
];

const lunch: Checkpoint = { id: 10, dayId: 1, kind: 'lunch', label: 'Lunch', start: T - 3600_000, end: T + 3600_000, everyone: false, forKind: null, forCol: null, forVal: null, tagline: null, pos: 0 };
const tea: Checkpoint = { id: 11, dayId: 2, kind: 'high_tea', label: 'High tea', start: T - 3600_000, end: T + 3600_000, everyone: false, forKind: null, forCol: null, forVal: null, tagline: null, pos: 0 };
const quiz: Checkpoint = { id: 12, dayId: 1, kind: 'quiz', label: 'Quiz', start: T + 3600_000, end: T + 7200_000, everyone: true, forKind: null, forCol: null, forVal: null, tagline: null, pos: 0 };

function state(recs: Rec[] = [], outbox: ManualItem[] = []): State {
  return fillState(emptyState(), {
    attendees: people,
    elig: [[3, KIND_BIT.high_tea, 2]],
    recs,
    outbox,
    checkpoints: [lunch, tea, quiz],
    days: [{ id: 1, date: '2026-12-10', label: 'Day 1' }, { id: 2, date: '2026-12-11', label: 'Day 2' }],
    meta: { lastAttendeeId: 12 },
  });
}

const names = (st: State, q: string) => search(st.list, q).hits.map((p) => p.name);

describe('search', () => {
  it('is case and accent insensitive and matches partial words', () => {
    const st = state();
    expect(names(st, 'jose')).toEqual(['José Álvarez']);
    expect(names(st, 'ALVA')).toEqual(['José Álvarez']);
    expect(names(st, 'zoe')).toEqual(['Zoë Patel']);
  });

  it('needs every term to match somewhere', () => {
    const st = state();
    expect(names(st, 'sha pri')).toEqual(['Priya Sharma']);
    expect(names(st, 'shah gujarat')).toEqual(['Rahul Shah']);
    expect(names(st, 'priya gujarat')).toEqual([]);
  });

  it('finds email, phone (with or without spaces) and #id', () => {
    const st = state();
    expect(names(st, 'zoe.p@')).toEqual(['Zoë Patel']);
    expect(names(st, '9876543210')).toEqual(['Priya Sharma']);
    expect(names(st, '98765 432')).toEqual(['Priya Sharma']);
    expect(names(st, '#12')[0]).toBe('Ananya Iyer');
    expect(names(st, '12')[0]).toBe('Ananya Iyer');
  });

  it('ranks name prefixes before other matches', () => {
    const st = state();
    // both match at a word start, so they sort by name
    expect(names(st, 'sha')).toEqual(['Priya Sharma', 'Rahul Shah']);
    // "Rahul" starts with "ra"; José only matches through his institution (Pramukhswami)
    expect(names(st, 'ra')).toEqual(['Rahul Shah', 'José Álvarez']);
  });

  it('limits results but reports the total', () => {
    const many: AttendeeRow[] = Array.from({ length: 600 }, (_, i) => [i + 1, `Person ${i + 1}`, `p${i + 1}@x.in`, '', '', 0]);
    const st = fillState(emptyState(), { attendees: many, elig: [], recs: [], outbox: [], checkpoints: [], days: [], meta: {} });
    const r = search(st.list, 'person', 30);
    expect(r.hits).toHaveLength(30);
    expect(r.total).toBe(600);
    expect(search(st.list, '   ').hits).toEqual([]);
  });
});

describe('local checks', () => {
  it('checks window, then eligibility, then duplicate', () => {
    const st = state([{ id: 'a', a: 4, c: 10, s: 0, t: T - 600_000, src: 0 }]);
    const p = (id: number) => st.people.get(id)!;
    expect(evaluate(st, p(1), lunch, T - 7200_000).result).toBe('no_window');
    expect(evaluate(st, p(1), lunch, lunch.end).result).toBe('no_window');
    expect(evaluate(st, p(2), lunch, T).result).toBe('not_eligible');
    expect(evaluate(st, p(1), lunch, T).result).toBe('ok');
    const dup = evaluate(st, p(4), lunch, T);
    expect(dup.result).toBe('duplicate');
    expect(dup.prev?.t).toBe(T - 600_000);
    // window wins over the duplicate
    expect(evaluate(st, p(4), lunch, T + 7200_000).result).toBe('no_window');
  });

  it('a meal window for quiz participants only lets in people registered for the quiz', () => {
    const st = state();
    const quizDayLunch: Checkpoint = { ...lunch, id: 13, forKind: 'quiz' };
    const p = (id: number) => st.people.get(id)!;
    expect(evaluate(st, p(1), quizDayLunch, T).result).toBe('ok'); // quiz + lunch
    expect(evaluate(st, p(4), quizDayLunch, T).result).toBe('not_eligible'); // lunch only
    expect(statusFor(st, p(4), quizDayLunch)).toEqual({ k: 'no' });
    expect(resultLine('not_eligible', 'lunch', 'Lunch', { forKind: 'quiz' })).toBe('Lunch today is for quiz participants');
    expect(resultLine('not_eligible', 'lunch', 'Lunch')).toBe('Not registered for lunch');
  });

  it('refuses a cancelled registration, and checks a window for one sheet group', () => {
    const st = fillState(emptyState(), {
      attendees: [
        [1, 'Junior One', 'j@x.in', '', '', KIND_BIT.quiz, 0, { 'Quiz Category': 'Junior Quiz' }],
        [2, 'Senior Two', 's@x.in', '', '', KIND_BIT.quiz, 0, { 'Quiz Category': 'Senior Quiz' }],
        [3, 'Gone Three', 'g@x.in', '', '', KIND_BIT.quiz, 1],
      ],
      elig: [], recs: [], outbox: [], days: [], checkpoints: [], meta: {},
    } as never);
    const junior: Checkpoint = { ...quiz, id: 20, everyone: false, start: T - 1, end: T + 1, forCol: 'Quiz Category', forVal: 'Junior Quiz' };
    const p = (id: number) => st.people.get(id)!;
    expect(evaluate(st, p(1), junior, T).result).toBe('ok');
    expect(evaluate(st, p(2), junior, T).result).toBe('not_eligible');
    expect(evaluate(st, p(3), junior, T).result).toBe('cancelled');
    expect(statusFor(st, p(3), junior)).toEqual({ k: 'cancelled' });
    expect(resultLine('not_eligible', 'quiz', 'Junior quiz', { forVal: 'Junior Quiz' })).toBe('Junior quiz is only for Junior Quiz');
  });

  it('checks a test pass by the practice clock, and everyone else by the real time', () => {
    const st = fillState(emptyState(), {
      attendees: [[1, 'Test Pass', '', '', 'Test pass', KIND_BIT.lunch, 2], [2, 'Real Person', 'r@x.in', '', '', KIND_BIT.lunch]],
      elig: [], recs: [], outbox: [], days: [], checkpoints: [], meta: {},
    } as never);
    const later: Checkpoint = { ...lunch, id: 30, start: T + 3 * 3600_000, end: T + 4 * 3600_000 };
    const p = (id: number) => st.people.get(id)!;
    expect(evaluate(st, p(1), later, T).result).toBe('no_window');
    st.meta.practiceAt = later.start + 60_000;
    expect(evaluate(st, p(1), later, T).result).toBe('ok');
    expect(evaluate(st, p(2), later, T).result).toBe('no_window');
  });

  it('honours everyone-eligible and day-specific eligibility', () => {
    const st = state();
    expect(evaluate(st, st.people.get(12)!, quiz, quiz.start).result).toBe('ok');
    expect(evaluate(st, st.people.get(3)!, tea, T).result).toBe('ok');
    expect(evaluate(st, st.people.get(1)!, tea, T).result).toBe('not_eligible');
  });

  it('ignores flagged and undone check-ins and reports the earliest ok one', () => {
    const st = state([
      { id: 'x', a: 1, c: 10, s: 2, t: T - 900_000, src: 0 },
      { id: 'y', a: 1, c: 10, s: 1, t: T - 800_000, src: 1 },
    ]);
    expect(evaluate(st, st.people.get(1)!, lunch, T).result).toBe('ok');
    addLocal(st, { id: 'z', type: 'checkin', attendeeId: 1, checkpointId: 10, clientTime: T - 100, deviceId: 'd' },
      { id: 'z', a: 1, c: 10, s: 0, t: T - 100, src: 1, mine: 1 });
    expect(statusFor(st, st.people.get(1)!, lunch)).toEqual({ k: 'in', at: T - 100 });
    expect(evaluate(st, st.people.get(1)!, lunch, T).result).toBe('duplicate');
  });
});

describe('merging a pull', () => {
  const base = { serverTime: T, full: false, attendees: [], elig: [], checkins: [], days: [], checkpoints: [lunch] };

  it('acknowledges outbox items and lets the server status win', () => {
    const outbox: ManualItem[] = [
      { id: 'c1', type: 'checkin', attendeeId: 1, checkpointId: 10, clientTime: T, deviceId: 'd' },
      { id: 'c2', type: 'checkin', attendeeId: 4, checkpointId: 10, clientTime: T, deviceId: 'd' },
      { id: 'c3', type: 'checkin', attendeeId: 99, checkpointId: 10, clientTime: T, deviceId: 'd' },
      { id: 'a1', type: 'attempt', attendeeId: 2, checkpointId: 10, clientTime: T, deviceId: 'd', result: 'not_eligible' },
      { id: 'c4', type: 'checkin', attendeeId: 12, checkpointId: 10, clientTime: T, deviceId: 'd' },
    ];
    const recs: Rec[] = ['c1', 'c2', 'c3', 'c4'].map((id, i) => ({ id, a: [1, 4, 99, 12][i], c: 10, s: 0, t: T, src: 1, mine: 1 }));
    const st = state(recs, outbox);
    const res: ManualSyncResponse = {
      ...base,
      attendees: [[13, 'New Person', 'new@x.in', '', '', KIND_BIT.lunch]],
      checkins: [['s1', 2, 10, 0, T - 5000, 0]],
      results: [
        { id: 'c1', status: 'ok' },
        { id: 'c2', status: 'duplicate_flagged' },
        { id: 'c3', status: 'rejected' },
        { id: 'a1', status: 'recorded' },
      ],
    };
    const plan = planPull(st, res);
    applyPlan(st, plan);
    expect([...st.outbox.keys()]).toEqual(['c4']);
    expect(st.recs.get('c1')?.s).toBe(0);
    expect(st.recs.get('c2')?.s).toBe(1);
    expect(st.recs.get('c2')?.mine).toBe(1);
    expect(st.recs.has('c3')).toBe(false);
    expect(st.recs.get('s1')?.src).toBe(0);
    expect(st.people.get(13)?.name).toBe('New Person');
    expect(st.list).toHaveLength(people.length + 1);
    expect(plan.lastAttendeeId).toBe(13);
    // c2 was flagged, so the person is no longer checked in locally
    expect(statusFor(st, st.people.get(4)!, lunch).k).toBe('yes');
  });

  it('a server row overrides a local one (e.g. undone on the dashboard)', () => {
    const st = state([{ id: 'c1', a: 1, c: 10, s: 0, t: T, src: 1, mine: 1 }]);
    applyPlan(st, planPull(st, { ...base, checkins: [['c1', 1, 10, 2, T, 1]] }));
    expect(st.recs.get('c1')).toEqual({ id: 'c1', a: 1, c: 10, s: 2, t: T, src: 1, mine: 1 });
  });

  it('a full download replaces data but keeps unsynced local check-ins', () => {
    const outbox: ManualItem[] = [{ id: 'p1', type: 'checkin', attendeeId: 1, checkpointId: 10, clientTime: T, deviceId: 'd' }];
    const st = state(
      [
        { id: 'p1', a: 1, c: 10, s: 0, t: T, src: 1, mine: 1 },
        { id: 'old', a: 4, c: 10, s: 0, t: T, src: 0 },
        { id: 'mine-synced', a: 4, c: 11, s: 0, t: T, src: 1, mine: 1 },
      ],
      outbox,
    );
    const plan = planPull(st, {
      ...base,
      full: true,
      attendees: [people[0], people[3]],
      checkins: [['mine-synced', 4, 11, 0, T, 1]],
    });
    applyPlan(st, plan);
    expect([...st.recs.keys()].sort()).toEqual(['mine-synced', 'p1']);
    expect(st.recs.get('mine-synced')?.mine).toBe(1);
    expect(st.outbox.size).toBe(1);
    expect(st.people.size).toBe(2);
    expect(st.eligDay.size).toBe(0);
    expect(plan.lastAttendeeId).toBe(4);
  });

  it('keeps lastAttendeeId when nothing new arrives', () => {
    const st = state();
    expect(planPull(st, base).lastAttendeeId).toBe(12);
  });
});

describe('toPerson', () => {
  it('tolerates empty fields', () => {
    const p = toPerson([7, 'A', '', '', '', 0]);
    expect(p.hay.includes('#7')).toBe(true);
  });

  it('is found by the registration code on the pass', () => {
    const p = toPerson([7, 'A', '', '', '', 0]);
    for (const q of ['#0007', '0007', '#7', '7', 'QC-0007', 'qc0007']) expect(search([p], q).hits.map((x) => x.id)).toEqual([7]);
  });
});

describe('registration code', () => {
  it('shows QC- and four digits, and reads back what a volunteer types, with or without QC', () => {
    expect(regCode(7)).toBe('QC-0007');
    expect(regCode(12345)).toBe('QC-12345');
    expect(idFromCode('QC-0123')).toBe(123);
    expect(idFromCode('qc 0123')).toBe(123);
    expect(idFromCode('QC0123')).toBe(123);
    expect(idFromCode('QCX0123')).toBeNull();
    expect(idFromCode('0123')).toBe(123);
    expect(idFromCode(' #123 ')).toBe(123);
    expect(idFromCode('# 0007')).toBe(7);
    expect(idFromCode('0')).toBeNull();
    expect(idFromCode('12a')).toBeNull();
    expect(idFromCode('https://x.dev/p/AAAAAAAAAAAAAAAAAAAAAA')).toBeNull();
  });
});

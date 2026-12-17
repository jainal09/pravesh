// Pure logic for manual check-in: search, local checks and merging server pulls.
// No DOM or storage access here, so it can be unit tested on its own.

import type { AttendeeRow, Checkpoint, Day, EligRow, ManualItem, ManualPull, ManualSyncResponse, Me } from '../../shared/api';
import { KIND_BIT, fold, regCode, regDigits } from '../../shared/core';

/** A check-in known to this laptop, from the server or made at this desk. */
export interface Rec {
  id: string;
  a: number; // attendee id
  c: number; // checkpoint id
  s: 0 | 1 | 2; // 0 ok, 1 duplicate_flagged, 2 undone
  t: number; // check-in time
  src: 0 | 1; // 0 scan, 1 manual
  mine?: 1; // made at this desk
}

export interface Person {
  id: number;
  name: string;
  email: string;
  phone: string;
  inst: string;
  mask: number; // day-independent eligibility (KIND_BIT)
  key: string; // folded name, for ranking and sorting
  hay: string; // folded search text
  cancelled?: boolean; // registration cancelled: refused everywhere
  test?: boolean; // a test pass: goes by the practice clock when it is set
  cats?: Record<string, string>; // sheet values that windows ask for ({ "Quiz Category": "Junior Quiz" })
}

export interface Meta {
  lastSync?: number; // serverTime of the last pull; the next `since`
  lastAttendeeId?: number;
  bootAt?: number; // serverTime of the last full download
  deviceId?: string;
  skew?: number; // server clock minus laptop clock, ms
  me?: Me;
  practiceAt?: number | null; // the practice clock: test passes are checked as if it were this time
  epoch?: string; // which copy of the data was downloaded (see ManualPull.epoch)
}

export interface State {
  people: Map<number, Person>;
  list: Person[];
  eligDay: Set<string>;
  recs: Map<string, Rec>;
  outbox: Map<string, ManualItem>;
  days: Day[];
  checkpoints: Checkpoint[];
  meta: Meta;
  ok: Map<string, Rec> | null; // earliest ok check-in per "attendee:checkpoint", rebuilt on demand
}

export interface StoredData {
  attendees: AttendeeRow[];
  elig: EligRow[];
  recs: Rec[];
  outbox: ManualItem[];
  checkpoints: Checkpoint[];
  days: Day[];
  meta: Meta;
}

const SEP = '\u0001';
export const eligKey = (a: number, bit: number, day: number) => `${a}:${bit}:${day}`;
const pairKey = (a: number, c: number) => `${a}:${c}`;

export function toPerson(r: AttendeeRow): Person {
  const [id, name, email, phone, inst, mask, flags = 0, cats] = r;
  const ph = phone ?? '';
  // "#7", "0007", "QC-0007" and "QC0007" (the registration code on the pass) all find this person.
  const parts = [name, email, ph, ph.replace(/\D/g, ''), inst, '#' + id, '#' + regDigits(id), regCode(id), 'QC' + regDigits(id)];
  return {
    id,
    name: name ?? '',
    email: email ?? '',
    phone: ph,
    inst: inst ?? '',
    mask: mask | 0,
    key: fold(name ?? ''),
    hay: parts.map((p) => fold(String(p ?? ''))).join(SEP),
    ...(flags & 1 ? { cancelled: true } : {}),
    ...(flags & 2 ? { test: true } : {}),
    ...(cats && Object.keys(cats).length ? { cats } : {}),
  };
}

export function emptyState(): State {
  return {
    people: new Map(), list: [], eligDay: new Set(), recs: new Map(), outbox: new Map(),
    days: [], checkpoints: [], meta: {}, ok: null,
  };
}

/** Replace the contents of `st` with stored data (keeps the object identity). */
export function fillState(st: State, d: StoredData): State {
  st.people = new Map(d.attendees.map((r) => [r[0], toPerson(r)]));
  st.list = [...st.people.values()];
  st.eligDay = new Set(d.elig.map(([a, bit, day]) => eligKey(a, bit, day)));
  st.recs = new Map(d.recs.map((r) => [r.id, r]));
  st.outbox = new Map(d.outbox.map((i) => [i.id, i]));
  st.checkpoints = d.checkpoints;
  st.days = d.days;
  st.meta = d.meta;
  st.ok = null;
  return st;
}

/** Record a local check-in (or rejected try) that was just saved. */
export function addLocal(st: State, item: ManualItem, rec?: Rec) {
  st.outbox.set(item.id, item);
  if (rec) {
    st.recs.set(rec.id, rec);
    st.ok = null;
  }
}

// ---------- Search ----------

export interface SearchResult { hits: Person[]; total: number }

/**
 * Every query term must be a substring of the person's folded text
 * (name, email, phone, phone digits, institution, #id, registration code).
 */
export function search(list: Person[], query: string, limit = 30): SearchResult {
  const f = fold(query);
  if (!f) return { hits: [], total: 0 };
  const terms = f.split(' ');
  const idq = /^#?\d+$/.test(f) ? Number(f.replace('#', '')) : -1;
  const found: [number, Person][] = [];
  outer: for (const p of list) {
    for (const t of terms) if (!p.hay.includes(t)) continue outer;
    found.push([rank(p, f, terms, idq), p]);
  }
  found.sort((x, y) => x[0] - y[0] || (x[1].key < y[1].key ? -1 : x[1].key > y[1].key ? 1 : x[1].id - y[1].id));
  return { hits: found.slice(0, limit).map((x) => x[1]), total: found.length };
}

function rank(p: Person, f: string, terms: string[], idq: number): number {
  if (p.id === idq) return 0;
  if (p.key.startsWith(f)) return 1;
  if (terms.every((t) => p.key.startsWith(t) || p.key.includes(' ' + t))) return 2;
  if (terms.every((t) => p.key.includes(t))) return 3;
  return 4;
}

// ---------- Local checks ----------

export type LocalResult = 'ok' | 'duplicate' | 'not_eligible' | 'no_window' | 'cancelled';

export function okIndex(st: State): Map<string, Rec> {
  if (st.ok) return st.ok;
  const m = new Map<string, Rec>();
  for (const r of st.recs.values()) {
    if (r.s !== 0) continue;
    const k = pairKey(r.a, r.c);
    const prev = m.get(k);
    if (!prev || r.t < prev.t) m.set(k, r);
  }
  return (st.ok = m);
}

export function isEligible(st: State, p: Person, cp: Checkpoint): boolean {
  if (p.cancelled) return false;
  if (cp.everyone) return true;
  const bit = KIND_BIT[cp.forKind ?? cp.kind];
  const registered = (p.mask & bit) !== 0 || st.eligDay.has(eligKey(p.id, bit, cp.dayId)) || st.eligDay.has(eligKey(p.id, bit, 0));
  // A window for one sheet value (Quiz Category = Junior Quiz).
  return registered && (!cp.forCol || p.cats?.[cp.forCol] === cp.forVal);
}

/** Same order as the server: window, then eligibility, then duplicate. */
export function evaluate(st: State, p: Person, cp: Checkpoint, now: number): { result: LocalResult; prev?: Rec } {
  if (p.cancelled) return { result: 'cancelled' };
  // A test pass goes by the practice clock when it is set; everyone else by the real time.
  const clock = p.test && st.meta.practiceAt ? st.meta.practiceAt : now;
  if (clock < cp.start || clock >= cp.end) return { result: 'no_window' };
  if (!isEligible(st, p, cp)) return { result: 'not_eligible' };
  const prev = okIndex(st).get(pairKey(p.id, cp.id));
  return prev ? { result: 'duplicate', prev } : { result: 'ok' };
}

export type PersonStatus = { k: 'in'; at: number } | { k: 'no' } | { k: 'yes' } | { k: 'cancelled' };

/** What the search list shows for a person at the selected checkpoint. */
export function statusFor(st: State, p: Person, cp: Checkpoint): PersonStatus {
  if (p.cancelled) return { k: 'cancelled' };
  const prev = okIndex(st).get(pairKey(p.id, cp.id));
  if (prev) return { k: 'in', at: prev.t };
  return isEligible(st, p, cp) ? { k: 'yes' } : { k: 'no' };
}

export function countFor(st: State, cp: Checkpoint): { ok: number; eligible: number } {
  let ok = 0;
  for (const r of okIndex(st).values()) if (r.c === cp.id) ok++;
  let eligible = 0;
  for (const p of st.list) if (isEligible(st, p, cp)) eligible++;
  return { ok, eligible };
}

// ---------- Merging a pull ----------

export interface Plan {
  full: boolean; // replace attendees, eligibility and check-ins
  people: AttendeeRow[];
  elig: EligRow[];
  put: Rec[];
  del: string[];
  acked: string[]; // outbox ids the server acknowledged
  days: Day[];
  checkpoints: Checkpoint[];
  lastAttendeeId: number;
}

type Pull = ManualPull & { results?: ManualSyncResponse['results'] };

/** Work out what a pull changes. Server status wins; unconfirmed local check-ins are kept. */
export function planPull(st: State, res: Pull): Plan {
  const put = new Map<string, Rec>();
  const del = new Set<string>();
  const acked: string[] = [];

  for (const r of res.results ?? []) {
    const item = st.outbox.get(r.id);
    if (!item) continue;
    acked.push(r.id);
    if (item.type !== 'checkin') continue;
    if (r.status === 'rejected') {
      del.add(r.id);
      continue;
    }
    const rec = st.recs.get(r.id);
    if (rec && (r.status === 'ok' || r.status === 'duplicate_flagged')) put.set(r.id, { ...rec, s: r.status === 'ok' ? 0 : 1 });
  }

  for (const [id, a, c, s, t, src] of res.checkins) {
    const rec: Rec = { id, a, c, s, t, src };
    if (st.recs.get(id)?.mine) rec.mine = 1;
    put.set(id, rec);
    del.delete(id);
  }

  if (res.full) {
    // Keep check-ins made here that are still waiting to sync.
    for (const item of st.outbox.values()) {
      const old = st.recs.get(item.id);
      if (item.type === 'checkin' && old && !put.has(item.id) && !del.has(item.id)) put.set(item.id, old);
    }
  }

  let last = res.full ? 0 : st.meta.lastAttendeeId ?? 0;
  for (const r of res.attendees) if (r[0] > last) last = r[0];

  return {
    full: res.full,
    people: res.attendees,
    elig: res.elig,
    put: [...put.values()],
    del: [...del],
    acked,
    days: res.days,
    checkpoints: res.checkpoints,
    lastAttendeeId: last,
  };
}

export function applyPlan(st: State, p: Plan) {
  if (p.full) {
    st.people.clear();
    st.eligDay.clear();
    st.recs.clear();
  }
  for (const r of p.people) st.people.set(r[0], toPerson(r));
  if (p.full || p.people.length) st.list = [...st.people.values()];
  for (const [a, bit, day] of p.elig) st.eligDay.add(eligKey(a, bit, day));
  for (const id of p.del) st.recs.delete(id);
  for (const r of p.put) st.recs.set(r.id, r);
  for (const id of p.acked) st.outbox.delete(id);
  st.days = p.days;
  st.checkpoints = p.checkpoints;
  st.meta.lastAttendeeId = p.lastAttendeeId;
  st.ok = null;
}

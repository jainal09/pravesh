// IndexedDB storage for manual mode: a tiny promise wrapper, no libraries.

import type { AttendeeRow, Checkpoint, Day, EligRow, ManualItem } from '../../shared/api';
import type { Meta, Plan, Rec, StoredData } from './model';

const NAME = 'pravesh-manual';
const VERSION = 1;

export type StoreName = 'attendees' | 'elig' | 'checkins' | 'checkpoints' | 'days' | 'outbox' | 'meta';
const ALL: StoreName[] = ['attendees', 'elig', 'checkins', 'checkpoints', 'days', 'outbox', 'meta'];
// attendees, elig and meta use out-of-line keys (row id, the elig row itself, the meta key).
const KEY_PATH: Partial<Record<StoreName, string>> = { checkins: 'id', checkpoints: 'id', days: 'id', outbox: 'id' };

let dbp: Promise<IDBDatabase> | null = null;

export function openDb(): Promise<IDBDatabase> {
  return (dbp ??= new Promise<IDBDatabase>((resolve, reject) => {
    const r = indexedDB.open(NAME, VERSION);
    r.onupgradeneeded = () => {
      const db = r.result;
      for (const n of ALL) {
        if (!db.objectStoreNames.contains(n)) db.createObjectStore(n, KEY_PATH[n] ? { keyPath: KEY_PATH[n] } : undefined);
      }
    };
    r.onsuccess = () => {
      const db = r.result;
      db.onversionchange = () => {
        db.close();
        dbp = null;
      };
      resolve(db);
    };
    r.onerror = () => {
      dbp = null;
      reject(r.error ?? new Error('IndexedDB unavailable'));
    };
  }));
}

const req = <T>(r: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });

/** Run writes in one transaction; resolves once it has committed. */
export async function write(
  stores: StoreName[],
  fn: (s: (n: StoreName) => IDBObjectStore) => void,
  strict = false,
): Promise<void> {
  const db = await openDb();
  const t = db.transaction(stores, 'readwrite', { durability: strict ? 'strict' : 'default' });
  const done = new Promise<void>((resolve, reject) => {
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error ?? new Error('Transaction aborted'));
  });
  try {
    fn((n) => t.objectStore(n));
  } catch (e) {
    t.abort();
    throw e;
  }
  return done;
}

export async function loadAll(): Promise<StoredData> {
  const db = await openDb();
  const t = db.transaction(ALL, 'readonly');
  const all = <T>(n: StoreName) => req(t.objectStore(n).getAll()) as Promise<T[]>;
  const [attendees, elig, recs, checkpoints, days, outbox, metaVals, metaKeys] = await Promise.all([
    all<AttendeeRow>('attendees'),
    all<EligRow>('elig'),
    all<Rec>('checkins'),
    all<Checkpoint>('checkpoints'),
    all<Day>('days'),
    all<ManualItem>('outbox'),
    all<unknown>('meta'),
    req(t.objectStore('meta').getAllKeys()),
  ]);
  const meta: Record<string, unknown> = {};
  metaKeys.forEach((k, i) => (meta[String(k)] = metaVals[i]));
  return { attendees, elig, recs, checkpoints, days, outbox, meta: meta as Meta };
}

export function putMeta(meta: Meta): Promise<void> {
  return write(['meta'], (s) => {
    for (const [k, v] of Object.entries(meta)) if (v !== undefined) s('meta').put(v, k);
  });
}

/** Persist a merge plan and its meta in a single transaction. */
export function persistPlan(p: Plan, meta: Meta): Promise<void> {
  return write(ALL, (s) => {
    const wipe: StoreName[] = p.full ? ['attendees', 'elig', 'checkins', 'checkpoints', 'days'] : ['checkpoints', 'days'];
    for (const n of wipe) s(n).clear();
    const att = s('attendees');
    for (const r of p.people) att.put(r, r[0]);
    const el = s('elig');
    for (const e of p.elig) el.put(e, e);
    const ci = s('checkins');
    for (const id of p.del) ci.delete(id);
    for (const r of p.put) ci.put(r);
    const ob = s('outbox');
    for (const id of p.acked) ob.delete(id);
    const cp = s('checkpoints');
    for (const c of p.checkpoints) cp.put(c);
    const dy = s('days');
    for (const d of p.days) dy.put(d);
    const m = s('meta');
    for (const [k, v] of Object.entries(meta)) if (v !== undefined) m.put(v, k);
  });
}

// Check-ins, merges and reloads run one at a time so none of them sees half-applied state.
let chain: Promise<unknown> = Promise.resolve();
export function serial<T>(fn: () => Promise<T>): Promise<T> {
  const p = chain.then(fn);
  chain = p.catch(() => undefined);
  return p;
}

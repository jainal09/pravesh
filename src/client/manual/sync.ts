// Background sync: push the outbox, pull server changes, merge into IndexedDB and memory.

import { api, ApiError } from '../lib';
import type { ManualPull, ManualSyncRequest, ManualSyncResponse } from '../../shared/api';
import { loadAll, persistPlan, serial } from './db';
import { applyPlan, fillState, planPull, type Meta, type State } from './model';

const CHUNK = 200; // max items per request (contract)
const EVERY = 45_000; // background sync interval while online
const OVERLAP = 10_000; // re-pull a little before `since` so late server commits are not missed
const SKEW_MIN = 60_000; // correct the laptop clock only when it is clearly wrong

export interface SyncStatus {
  busy: boolean;
  error: string; // short text of the last failure, '' after a success
  errorAt: number;
  auth: boolean; // session expired: keep the outbox, ask to log in
  reach: boolean | null; // did the last request reach the server
  lastTry: number;
}

export type Sync = ReturnType<typeof createSync>;

// `changed(true)` after data changed, `changed(false)` when only the status did.
export function createSync(st: State, changed: (data: boolean) => void) {
  const status: SyncStatus = { busy: false, error: '', errorAt: 0, auth: false, reach: null, lastTry: 0 };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let due = 0;
  let again = false;
  const bc = typeof BroadcastChannel === 'function' ? new BroadcastChannel('pv-manual') : null;

  /** Laptop time, corrected when its clock is far off the server's. */
  function clock(): number {
    const k = st.meta.skew ?? 0;
    return Date.now() + (Math.abs(k) > SKEW_MIN ? k : 0);
  }

  function ok() {
    status.error = '';
    status.auth = false;
    status.reach = true;
  }

  function fail(e: unknown) {
    status.errorAt = Date.now();
    if (e instanceof ApiError) {
      if (e.status === 401) {
        status.auth = true;
        status.reach = true;
        status.error = 'Session expired';
      } else if (e.status === 0) {
        status.reach = false;
        status.error = navigator.onLine ? 'Server not reachable' : 'No connection';
      } else {
        status.reach = true;
        status.error = e.status >= 500 ? `Server error ${e.status}` : e.message;
      }
    } else {
      status.error = 'Could not save on this laptop';
    }
  }

  /** Merge a pull into IndexedDB first, then memory. Returns how many outbox items were acknowledged. */
  async function apply(res: ManualPull & Partial<ManualSyncResponse>, t0: number, t1: number, full: boolean): Promise<number> {
    const acked = await serial(async () => {
      const plan = planPull(st, full ? { ...res, full: true } : res);
      const meta: Meta = { lastSync: res.serverTime, lastAttendeeId: plan.lastAttendeeId, practiceAt: res.practiceAt ?? null };
      if (full) {
        meta.bootAt = res.serverTime;
        meta.epoch = res.epoch;
      }
      if (t1 - t0 < 5000) meta.skew = Math.round(res.serverTime - (t0 + t1) / 2);
      await persistPlan(plan, meta);
      applyPlan(st, plan);
      Object.assign(st.meta, meta);
      return plan.acked.length;
    });
    notifyOthers();
    changed(true);
    return acked;
  }

  async function pushPull() {
    let rounds = Math.max(1, Math.ceil(st.outbox.size / CHUNK));
    while (rounds-- > 0) {
      const items = [...st.outbox.values()].sort((a, b) => a.clientTime - b.clientTime).slice(0, CHUNK);
      const body: ManualSyncRequest = {
        since: Math.max(0, (st.meta.lastSync ?? 0) - OVERLAP),
        lastAttendeeId: st.meta.lastAttendeeId ?? 0,
        items,
        epoch: st.meta.epoch,
      };
      const t0 = Date.now();
      const res = await api<ManualSyncResponse>('/api/manual/sync', { body, noRedirect: true, timeout: 30_000 });
      // The data was wiped since this copy was downloaded (or this copy predates versions): its people and
      // check-ins may be gone or be someone else now. Start afresh.
      if (res.epoch !== st.meta.epoch) {
        await apply(res, t0, Date.now(), false); // drops the items the server refused
        const t2 = Date.now();
        const fresh = await api<ManualPull>('/api/manual/bootstrap', { noRedirect: true, timeout: 90_000 });
        await apply(fresh, t2, Date.now(), true);
        return;
      }
      const acked = await apply(res, t0, Date.now(), false);
      if (items.length && !acked) break; // server kept nothing: try again on the next round
    }
  }

  async function withLock(fn: () => Promise<void>) {
    // One tab syncs at a time on this laptop.
    if (navigator.locks) await navigator.locks.request('pv-manual-sync', fn);
    else await fn();
  }

  /** Sync now. Never throws; the outcome is in `status`. */
  async function now(): Promise<void> {
    clearTimeout(timer);
    timer = undefined;
    if (status.busy) {
      again = true;
      return;
    }
    status.busy = true;
    changed(false);
    try {
      await withLock(pushPull);
      ok();
    } catch (e) {
      fail(e);
    } finally {
      status.busy = false;
      status.lastTry = Date.now();
      changed(false);
      if (again) {
        again = false;
        schedule(1000);
      }
    }
  }

  /** Sync in `ms` unless one is already due sooner (so a stream of check-ins cannot postpone it forever). */
  function schedule(ms: number) {
    const at = Date.now() + ms;
    if (timer !== undefined && due <= at) return;
    clearTimeout(timer);
    due = at;
    timer = setTimeout(() => {
      timer = undefined;
      void now();
    }, ms);
  }

  /** Full download. Pushes the outbox first and keeps it. Throws on failure. */
  async function download(): Promise<void> {
    if (st.outbox.size) await now();
    while (status.busy) await new Promise((r) => setTimeout(r, 200));
    status.busy = true;
    changed(false);
    try {
      await withLock(async () => {
        const t0 = Date.now();
        const res = await api<ManualPull>('/api/manual/bootstrap', { noRedirect: true, timeout: 90_000 });
        await apply(res, t0, Date.now(), true);
      });
      ok();
    } catch (e) {
      fail(e);
      throw e;
    } finally {
      status.busy = false;
      status.lastTry = Date.now();
      changed(false);
    }
  }

  function notifyOthers() {
    bc?.postMessage('changed');
  }

  let reloadTimer: ReturnType<typeof setTimeout> | undefined;
  if (bc) {
    // Another tab on this laptop wrote to IndexedDB: reload from it.
    bc.onmessage = () => {
      clearTimeout(reloadTimer);
      reloadTimer = setTimeout(() => {
        void serial(async () => fillState(st, await loadAll())).then(() => changed(true), () => undefined);
      }, 150);
    };
  }

  function start() {
    setInterval(() => {
      if (navigator.onLine && !status.busy && Date.now() - status.lastTry >= EVERY) void now();
    }, 5000);
    addEventListener('online', () => void now());
    addEventListener('offline', () => {
      status.reach = false;
      changed(false);
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && navigator.onLine && Date.now() - status.lastTry > 15_000) void now();
    });
  }

  return { status, clock, now, schedule, download, start, notifyOthers };
}

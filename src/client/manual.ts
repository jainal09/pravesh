// Manual check-in: the offline-first desk mode for a laptop.
// Everything lives in IndexedDB. A check-in is saved locally first and synced in the background.

import './base.css';
import './manual.css';
import type { Checkpoint, ManualItem, Me } from '../shared/api';
import {
  ApiError, KIND_LETTER, activeCheckpoint, api, startingCheckpoint, deviceId, fmtDay, fmtTime, fmtTimeSec, h, isMeal, mount, relTime, regCode, resultLine, showResult, sound, themeSwitch, logOut, clockPref, clockSwitch, todayIst, toast, utcToIst, uuid, windowOrder, type ResultView, tips,
} from './lib';
import { loadAll, openDb, putMeta, serial, write } from './manual/db';
import {
  addLocal, countFor, emptyState, evaluate, fillState, search, statusFor,
  type LocalResult, type Person, type Rec, type State,
} from './manual/model';
import { createSync, type Sync } from './manual/sync';

/** What this desk runs on, for the words on screen: "phone", "tablet" or "laptop". */
const DEVICE: 'phone' | 'tablet' | 'laptop' = (() => {
  const ua = navigator.userAgent;
  const hint = (navigator as Navigator & { userAgentData?: { mobile?: boolean } }).userAgentData?.mobile;
  if (hint ?? /Mobi|iPhone|iPod|Android.+Mobile/i.test(ua)) return 'phone';
  // iPads say "Macintosh" but have a touch screen.
  if (/iPad|Android|Tablet/i.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'tablet';
  return 'laptop';
})();

const CP_KEY = 'pv_manual_cp';
const LIMIT = 30;

const ICON = {
  check: '<path d="M3 8.5l3.2 3.2L13 4.8"/>',
  x: '<path d="M4 4l8 8M12 4l-8 8"/>',
  alert: '<path d="M8 3.5v5.5M8 12v.5"/>',
  clock: '<circle cx="8" cy="8" r="5.5"/><path d="M8 5v3.2l2 1.3"/>',
  dot: '<circle cx="8" cy="8" r="2.5" fill="currentColor" stroke="none"/>',
  search: '<circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5L14 14"/>',
};
type IconName = keyof typeof ICON;

function ic(name: IconName): HTMLElement {
  const el = h('span', { class: 'i', 'aria-hidden': 'true' });
  el.innerHTML = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICON[name]}</svg>`;
  return el;
}

const chip = (tone: '' | 'ok' | 'err' | 'warn', icon: IconName, text: string, title?: string) =>
  h('span', { class: `chip${tone ? ' chip-' + tone : ''}`, title }, ic(icon), text);

const num = (n: number) => n.toLocaleString('en-IN');
const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

// ---------- State ----------

let st: State = emptyState();
let sync: Sync;
let phase: 'boot' | 'download' | 'nodata' | 'ready' = 'boot';
let cpId = 0;
let query = '';
let hits: Person[] = [];
let total = 0;
let sel = 0;
let busy = false;
let leaving = false;
let cpSig = '';
let cpKey = '';

const topSync = byId('sync');
const syncBtn = byId<HTMLButtonElement>('syncbtn');
const banners = byId('banners');
const main = byId('main');
const eventEl = byId('event');
const dashEl = byId('dash');
themeSwitch(byId('theme'));

// Built once when the data is ready.
let els: {
  cp: HTMLElement; cpBody: HTMLElement; cpSel: HTMLSelectElement; q: HTMLInputElement;
  res: HTMLElement; desk: HTMLElement; info: HTMLElement; redl: HTMLButtonElement;
};

// ---------- Helpers ----------

const cpById = (id: number) => st.checkpoints.find((c) => c.id === id);
const current = () => cpById(cpId);
// The organisers' order (Windows page). Windows saved on this laptop before positions existed have no pos: by time.
const sortedCps = () => [...st.checkpoints].sort((a, b) => windowOrder({ ...a, pos: a.pos ?? 0 }, { ...b, pos: b.pos ?? 0 }));

function dayText(cp: Checkpoint): string {
  const d = st.days.find((x) => x.id === cp.dayId);
  if (!d) return fmtDay(utcToIst(cp.start).date);
  return d.label ? `${fmtDay(d.date)} · ${d.label}` : fmtDay(d.date);
}

/** "13:05:22", or "Thu 10 Dec 13:05:22" when not today. */
function stamp(ms: number, now: number): string {
  const d = utcToIst(ms).date;
  return d === todayIst(now) ? fmtTimeSec(ms) : `${fmtDay(d)} ${fmtTimeSec(ms)}`;
}

function pickCp(): Checkpoint | undefined {
  const list = sortedCps();
  if (!list.length) return undefined;
  const remembered = Number(localStorage.getItem(CP_KEY)) || undefined;
  const now = sync.clock();
  // undefined when several counters are open and this laptop has not chosen: ask, never guess.
  return startingCheckpoint(list, now, remembered);
}

function toLogin() {
  leaving = true;
  location.href = '/login?next=' + encodeURIComponent('/manual');
}

// ---------- Top bar and banners ----------

function renderTop() {
  const s = sync.status;
  const online = navigator.onLine && s.reach !== false;
  const pend = st.outbox.size;
  let checkins = 0;
  for (const i of st.outbox.values()) if (i.type === 'checkin') checkins++;
  const last = st.meta.lastSync;
  const now = sync.clock();
  mount(
    topSync,
    h('span', { class: `net ${online ? 'net-on' : 'net-off'}` }, online ? 'Online' : 'Offline'),
    h(
      'span',
      { class: 'last' },
      'Last synced ',
      last ? [h('b', { class: 'num' }, stamp(last, now)), ' ', h('span', { class: 'muted' }, `(${relTime(last, now)})`)] : h('b', null, 'never'),
    ),
    h(
      'span',
      {
        class: `pend${pend ? ' pend-has' : ''}`,
        title: pend ? `${checkins} check-ins and ${pend - checkins} rejected tries waiting to sync` : `Everything on this ${DEVICE} is on the server`,
      },
      pend ? [h('b', { class: 'num' }, num(pend)), ' unsynced'] : 'All synced',
    ),
    s.error ? h('span', { class: 'sync-err', title: `${s.error} (${fmtTimeSec(s.errorAt)})` }, ic('alert'), s.error) : null,
  );
  syncBtn.disabled = s.busy || phase !== 'ready';
  syncBtn.setAttribute('aria-busy', String(s.busy));
  syncBtn.title = pend ? `${num(pend)} waiting to be sent. Sync sends them now.` : 'Everything is sent. Sync also fetches the latest list.';
  mount(
    syncBtn,
    s.busy ? [h('span', { class: 'spin', 'aria-hidden': 'true' }), 'Syncing'] : ['Sync', pend ? h('span', { class: 'm-pendn', 'aria-label': `${num(pend)} waiting` }, num(pend)) : null],
  );
  eventEl.textContent = st.meta.me?.eventName ?? '';
  // Back to the dashboard for admins. The role is cached with the data, so this works offline too.
  dashEl.classList.toggle('hidden', st.meta.me?.role !== 'admin');
}

function renderBanners() {
  const out: HTMLElement[] = [];
  if (sync.status.auth) {
    out.push(
      h(
        'div',
        { class: 'notice notice-err banner' },
        ic('alert'),
        h('span', null, `Session expired. Check-ins stay saved on this ${DEVICE}. `),
        // A new tab, so this page stays open even if the login page fails to load.
        h('a', { href: '/login?next=%2Fmanual', target: '_blank', rel: 'noopener' }, 'Log in to sync'),
        h('span', null, ', then press Sync.'),
      ),
    );
  }
  if (st.meta.practiceAt) {
    // Organisers can turn it off here; it also turns itself off at midnight.
    const off = h('button', { class: 'btn btn-sm', type: 'button' }, 'Turn off');
    off.onclick = async () => {
      off.disabled = true;
      try {
        await api('/api/admin/practice', { method: 'PUT', body: { at: null } });
        st.meta.practiceAt = null;
        await putMeta({ practiceAt: null });
        renderBanners();
        toast('Practice clock off', 'ok');
      } catch (e) {
        off.disabled = false;
        toast(e instanceof ApiError && e.status === 0 ? 'You are offline. Turn it off when you are back online.' : e instanceof Error ? e.message : 'Could not turn it off', 'error');
      }
    };
    out.push(
      h('div', { class: 'notice notice-warn banner' }, ic('clock'),
        h('span', null, `Practice clock on: test passes are checked as if it were ${fmtDay(utcToIst(st.meta.practiceAt).date)}, ${fmtTime(st.meta.practiceAt)}. Real passes use the real time. `),
        st.meta.me?.role === 'admin' ? off : h('span', null, 'An organiser can turn it off on Test passes.')),
    );
  }
  const skew = st.meta.skew ?? 0;
  if (Math.abs(skew) > 60_000) {
    const min = Math.round(Math.abs(skew) / 60_000);
    out.push(
      h('div', { class: 'notice notice-warn banner' }, ic('clock'),
        `This ${DEVICE}'s clock is ${min} min ${skew > 0 ? 'behind' : 'ahead'}. Using server time.`),
    );
  }
  mount(banners, out);
}

// ---------- First run ----------

function renderPhase(p: 'download' | 'nodata', msg = '') {
  phase = p;
  if (p === 'download') {
    mount(
      main,
      h('div', { class: 'boot' },
        h('span', { class: 'spin spin-lg', 'aria-hidden': 'true' }),
        h('h1', null, 'Downloading the attendee list'),
        h('p', { class: 'muted' }, 'This happens once. After that, this page works without a connection.')),
    );
  } else {
    mount(
      main,
      h('div', { class: 'boot' },
        h('h1', null, `No data on this ${DEVICE} yet`),
        h('p', { class: 'muted' }, 'Connect to the internet once to download the attendee list. After that, this page works offline.'),
        msg ? h('p', { class: 'boot-err' }, ic('alert'), msg) : null,
        h('button', { class: 'btn btn-primary', type: 'button', onclick: () => void firstRun() }, 'Try again')),
    );
  }
  renderTop();
}

async function firstRun() {
  renderPhase('download');
  try {
    const me = await api<Me>('/api/me', { noRedirect: true });
    st.meta.me = me;
    await putMeta({ me });
    await sync.download();
    enterReady();
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) return toLogin();
    renderPhase('nodata', e instanceof Error ? e.message : 'Download failed.');
  }
}

// ---------- Main screen ----------

function buildMain() {
  const q = h('input', {
    id: 'q', type: 'search', class: 'q-input', placeholder: 'Search name, email, phone or registration code',
    autocomplete: 'off', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false', enterkeyhint: 'go',
    role: 'combobox', 'aria-expanded': 'false', 'aria-controls': 'res', 'aria-autocomplete': 'list',
    'aria-label': 'Search attendees',
  });
  const cpSel = h('select', { id: 'cpsel', 'aria-label': 'Counter' });
  const redl = h('button', { class: 'btn btn-sm', type: 'button' }, 'Re-download all data');
  els = {
    cp: h('section', { class: 'cp', 'aria-label': 'Counter' }),
    cpBody: h('div', { class: 'cp-body' }),
    cpSel,
    q,
    res: h('div', { id: 'res', class: 'res', role: 'listbox', 'aria-label': 'Matching people' }),
    desk: h('ol', { class: 'desk' }),
    info: h('dl', { class: 'kv' }),
    redl,
  };
  els.cp.append(els.cpBody, h('div', { class: 'cp-pick' }, h('label', { for: 'cpsel' }, 'Counter'), cpSel));

  const qIcon = ic('search');
  qIcon.classList.add('q-icon');
  mount(
    main,
    h('div', { class: 'work' },
      els.cp,
      tips('desk', [
        { id: 'search', text: 'Type a name, phone or code, then press Enter', target: '#q' },
        { id: 'offline', text: 'Works without internet; press Sync when you’re back online', target: '#syncbtn' },
      ], '/help#desk'),
      h('div', { class: 'q' }, qIcon, q),
      h('p', { class: 'q-hint' }, h('kbd', null, '↑'), h('kbd', null, '↓'), ' choose ', h('kbd', null, 'Enter'), ' check in ',
        h('kbd', null, 'Esc'), ' clear', h('span', { class: 'spacer' }), h('a', { href: '/help#desk' }, 'Help')),
      els.res),
    h('aside', { class: 'side' },
      h('section', { class: 'panel' }, h('div', { class: 'panel-head' }, h('h2', null, 'Recent at this desk')), els.desk),
      h('section', { class: 'panel' }, h('div', { class: 'panel-head' }, h('h2', null, `This ${DEVICE}`)),
        h('div', { class: 'panel-body' }, els.info, h('div', { class: 'row m-clock' }, h('span', { class: 'small muted' }, 'Times'), clockSwitch()), redl))),
  );

  q.addEventListener('input', () => setQuery(q.value));
  q.addEventListener('keydown', onSearchKey);
  cpSel.addEventListener('change', () => choose(Number(cpSel.value)));
  redl.addEventListener('click', () => void redownload());
}

function enterReady() {
  if (phase !== 'ready') {
    phase = 'ready';
    buildMain();
    cpId = pickCp()?.id ?? 0;
  }
  render();
  els.q.focus();
}

function render() {
  renderTop();
  renderBanners();
  if (phase !== 'ready') return;
  renderCp();
  renderResults();
  renderDesk();
  renderInfo();
}

function renderCp() {
  const list = sortedCps();
  // The 12/24-hour choice is part of it: the list shows times.
  const sig = JSON.stringify([list.map((c) => [c.id, c.label, c.start, c.end, c.dayId]), st.days, clockPref()]);
  if (sig !== cpSig) {
    cpSig = sig;
    const groups = new Map<number, Checkpoint[]>();
    for (const c of list) groups.set(c.dayId, [...(groups.get(c.dayId) ?? []), c]);
    mount(
      els.cpSel,
      h('option', { value: '0', disabled: list.length > 0 }, list.length ? 'Choose your counter' : 'No counters yet'),
      [...groups.values()].map((cs) =>
        h('optgroup', { label: dayText(cs[0]) },
          cs.map((c) => h('option', { value: String(c.id) }, `${c.label}, ${fmtTime(c.start)}–${fmtTime(c.end)}`)))),
    );
  }
  els.cpSel.value = String(cpId);
  els.cpSel.disabled = !list.length;

  const cp = current();
  if (!cp && list.length) {
    cpKey = '';
    els.cp.className = 'cp cp-none';
    mount(els.cpBody,
      h('div', { class: 'cp-kicker' }, 'Checking in for'),
      h('div', { class: 'cp-label' }, 'Choose your counter'),
      h('div', { class: 'cp-meta' }, whyChoose(list)));
    return;
  }
  if (!cp) {
    cpKey = '';
    els.cp.className = 'cp cp-none';
    mount(els.cpBody,
      h('div', { class: 'cp-kicker' }, 'Checking in for'),
      h('div', { class: 'cp-label' }, 'Not set up yet'),
      h('div', { class: 'cp-meta' }, 'The organisers still need to add the event days and counter times. Then press Sync.'));
    return;
  }
  const now = sync.clock();
  const open = now >= cp.start && now < cp.end;
  let state: HTMLElement;
  if (open) state = chip('ok', 'check', `Open until ${fmtTime(cp.end)}`);
  else if (now < cp.start) {
    const d = utcToIst(cp.start).date;
    state = chip('warn', 'clock', d === todayIst(now) ? `Opens at ${fmtTime(cp.start)}` : `Opens ${fmtDay(d)}`);
  } else state = chip('warn', 'alert', `Closed at ${fmtTime(cp.end)}`);

  const n = countFor(st, cp);
  const other = open ? undefined : activeCheckpoint(list, now);
  const key = [cp.id, cp.label, cp.start, cp.end, dayText(cp), state.textContent, n.ok, n.eligible, cp.everyone, other?.id].join('|');
  if (key === cpKey) return; // unchanged: keep the DOM (and any button under the mouse) as it is
  cpKey = key;
  els.cp.className = `cp k-${cp.kind} ${open ? 'cp-open' : 'cp-closed'}`;
  mount(
    els.cpBody,
    h('div', { class: 'cp-kicker' }, 'Checking in for'),
    h('div', { class: 'cp-line' }, h('i', { class: 'bul', 'aria-hidden': 'true' }, KIND_LETTER[cp.kind]), h('div', { class: 'cp-label' }, cp.label), state),
    h('div', { class: 'cp-meta' }, h('span', null, dayText(cp)), h('span', { class: 'num' }, `${fmtTime(cp.start)}–${fmtTime(cp.end)}`)),
    h('div', { class: 'cp-count num' },
      `${num(n.ok)} checked in, `, cp.everyone ? `everyone eligible (${num(n.eligible)})` : `${num(n.eligible)} registered`),
    other && other.id !== cp.id
      ? h('div', { class: 'cp-switch' }, ic('alert'), h('span', null, `${other.label} is open now.`),
          h('button', { class: 'btn btn-sm', type: 'button', onclick: () => choose(other.id) }, `Switch to ${other.label}`))
      : null,
  );
}

function choose(id: number) {
  cpId = id;
  localStorage.setItem(CP_KEY, String(id));
  renderCp();
  renderResults();
  els.q.focus();
}

function setQuery(v: string) {
  query = v;
  if (els.q.value !== v) els.q.value = v;
  runSearch(true);
  renderResults();
}

/** Search again; keep the same person selected when the data changes under us. */
function runSearch(reset: boolean) {
  const keep = reset ? undefined : hits[sel]?.id;
  const r = search(st.list, query, LIMIT);
  hits = r.hits;
  total = r.total;
  const i = keep === undefined ? -1 : hits.findIndex((p) => p.id === keep);
  sel = i >= 0 ? i : 0;
}

function renderResults(scroll = false) {
  const cp = current();
  els.q.setAttribute('aria-expanded', String(hits.length > 0));
  if (!query.trim()) {
    els.q.removeAttribute('aria-activedescendant');
    mount(els.res, h('div', { class: 'res-empty' },
      h('b', null, `${num(st.people.size)} people`), ` on this ${DEVICE}. Type part of a name, email, phone number, or the registration code from their pass.`));
    return;
  }
  if (!hits.length) {
    els.q.removeAttribute('aria-activedescendant');
    mount(els.res, h('div', { class: 'res-empty' }, `No one matches “${query.trim()}”. Try part of the first or last name, or the phone number.`));
    return;
  }
  mount(
    els.res,
    hits.map((p, i) => row(p, i, cp)),
    total > hits.length ? h('div', { class: 'res-more' }, `Showing ${hits.length} of ${num(total)}. Type more to narrow it down.`) : null,
  );
  const selEl = els.res.children[sel] as HTMLElement | undefined;
  if (selEl) {
    els.q.setAttribute('aria-activedescendant', selEl.id);
    if (scroll) selEl.scrollIntoView({ block: 'nearest' });
  }
}

function row(p: Person, i: number, cp?: Checkpoint): HTMLElement {
  let state: HTMLElement | null = null;
  if (cp) {
    const s = statusFor(st, p, cp);
    state =
      s.k === 'in' ? chip('ok', 'check', `Checked in ${fmtTime(s.at)}`)
      : s.k === 'cancelled' ? chip('err', 'x', 'Cancelled')
      : s.k === 'no' ? chip('err', 'x', 'Not registered')
      : chip('', 'dot', 'Eligible');
  }
  const sub = [p.email, p.phone, p.inst].filter(Boolean).join(' · ');
  const isSel = i === sel;
  return h(
    'div',
    {
      id: `p-${p.id}`, class: `pr${isSel ? ' sel' : ''}`, role: 'option', 'aria-selected': String(isSel),
      onclick: () => {
        sel = i;
        renderResults();
        els.q.focus();
      },
    },
    h('div', { class: 'pr-main' },
      h('div', { class: 'pr-name' }, p.name, h('span', { class: 'pr-id num', title: 'Registration code' }, regCode(p.id))),
      sub ? h('div', { class: 'pr-sub' }, sub) : null),
    state,
    h('button', {
      class: `btn btn-sm pr-go${isSel ? ' btn-primary' : ''}${cp ? '' : ' pr-go-off'}`, type: 'button', tabindex: '-1',
      title: cp ? undefined : 'Choose your counter first',
      onclick: (e: Event) => {
        e.stopPropagation();
        sel = i;
        void checkIn(p);
      },
    }, 'Check in'),
  );
}

function renderDesk() {
  const mine: Rec[] = [];
  for (const r of st.recs.values()) if (r.mine) mine.push(r);
  mine.sort((a, b) => b.t - a.t);
  if (!mine.length) {
    mount(els.desk, h('li', { class: 'desk-empty' }, `Check-ins made on this ${DEVICE} show up here.`));
    return;
  }
  mount(
    els.desk,
    mine.slice(0, 10).map((r) => {
      const p = st.people.get(r.a);
      const cp = cpById(r.c);
      const state = st.outbox.has(r.id)
        ? chip('', 'clock', 'Waiting', `Saved on this ${DEVICE}, not yet on the server`)
        : r.s === 1 ? chip('err', 'alert', 'Flagged', 'Someone else checked them in first. Listed on the dashboard.')
        : r.s === 2 ? chip('', 'x', 'Undone', 'Undone on the dashboard')
        : chip('ok', 'check', 'Synced');
      return h('li', null,
        h('span', { class: 'desk-t num' }, fmtTimeSec(r.t)),
        h('span', { class: 'desk-main' }, h('span', { class: 'desk-name' }, p?.name ?? regCode(r.a)), h('span', { class: 'desk-cp' }, cp?.label ?? '')),
        state);
    }),
  );
}

function renderInfo() {
  let known = 0;
  for (const r of st.recs.values()) if (r.s === 0) known++;
  const kv = (k: string, v: string) => [h('dt', null, k), h('dd', null, v)];
  mount(
    els.info,
    kv('People', num(st.people.size)),
    kv('Check-ins', num(known)),
    kv('Downloaded', st.meta.bootAt ? stamp(st.meta.bootAt, sync.clock()) : '–'),
    kv('Signed in as', st.meta.me?.username ?? '–'),
    kv('Device', st.meta.deviceId ?? '–'),
  );
}

// ---------- Check in ----------

/** Why the laptop asks instead of picking a counter itself. */
function whyChoose(list: Checkpoint[]): string {
  const now = sync.clock();
  const open = list.filter((c) => c.start <= now && now < c.end);
  if (open.length > 1) return `${open.length} counters are open now. Pick yours in the Counter list, so nobody is checked in at the wrong one.`;
  const next = list.filter((c) => c.start > now).sort((a, b) => a.start - b.start);
  const together = next.filter((c) => c.start === next[0]?.start);
  if (together.length > 1) {
    const names = together.map((c) => c.label);
    const all = names.length === 2 ? `${names[0]} and ${names[1]} both open` : `${names.slice(0, -1).join(', ')} and ${names.at(-1)} all open`;
    return `${all} at ${fmtTime(together[0].start)}, ${dayText(together[0])}. Pick your counter in the Counter list.`;
  }
  return 'Pick your counter in the Counter list.';
}

/** Bring the Counter list into view and make it blink, when someone tries to check in without one. */
function pointAtCounter() {
  const el = els.cpSel;
  el.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  el.classList.remove('tip-flash');
  void el.offsetWidth;
  el.classList.add('tip-flash');
  setTimeout(() => el.classList.remove('tip-flash'), 1600);
  el.focus({ preventScroll: true });
}

async function checkIn(p: Person) {
  if (busy) return;
  const picked = current();
  if (!picked) {
    toast('Choose your counter first, in the Counter list.', 'warn');
    pointAtCounter();
    return;
  }
  busy = true;
  sound.unlock();
  let out: { result: LocalResult; prev?: Rec; at: number; cp: Checkpoint };
  try {
    out = await serial(async () => {
      const cp = cpById(picked.id) ?? picked;
      const at = sync.clock();
      const ev = evaluate(st, p, cp, at);
      // A cancelled registration is only refused; there is nothing to record.
      if (ev.result === 'cancelled') return { ...ev, at, cp };
      const item: ManualItem = {
        id: uuid(), type: ev.result === 'ok' ? 'checkin' : 'attempt',
        attendeeId: p.id, checkpointId: cp.id, clientTime: at, deviceId: st.meta.deviceId ?? deviceId('desk'),
      };
      let rec: Rec | undefined;
      if (ev.result === 'ok') rec = { id: item.id, a: p.id, c: cp.id, s: 0, t: at, src: 1, mine: 1 };
      else item.result = ev.result;
      await write(['checkins', 'outbox'], (s) => {
        if (rec) s('checkins').put(rec);
        s('outbox').put(item);
      }, true);
      addLocal(st, item, rec);
      return { ...ev, at, cp };
    });
  } catch {
    sound.error();
    await showResult({ tone: 'error', title: 'Not saved', name: p.name, detail: `This ${DEVICE} could not store the check-in. Try again.`, ms: 0 });
    busy = false;
    els.q.focus();
    return;
  }

  sync.notifyOthers();
  sync.schedule(3000);
  render();

  const { result, prev, at, cp } = out;
  let v: ResultView;
  if (result === 'ok') {
    v = { tone: 'ok', title: isMeal(cp.kind) ? 'Enjoy your meal' : 'Checked in', name: p.name, detail: `${cp.label} · ${fmtTime(at)}`, ms: 1500 };
    sound.ok();
  } else {
    if (result === 'duplicate' && prev) {
      const by = prev.mine ? 'at this desk' : prev.src === 0 ? 'by a scanner' : 'at another desk';
      v = { tone: 'error', title: resultLine('duplicate', cp.kind, cp.label, { at: prev.t }), name: p.name, detail: `${cp.label} · first checked in ${by}`, ms: 4000 };
    } else if (result === 'cancelled') {
      v = { tone: 'error', title: 'Registration cancelled', name: p.name, detail: 'Ask the organisers before letting them in.', ms: 4000 };
    } else if (result === 'not_eligible') {
      v = { tone: 'error', title: resultLine('not_eligible', cp.kind, cp.label, { forKind: cp.forKind, forVal: cp.forVal }), name: p.name, detail: `${cp.label} · ${dayText(cp)}`, ms: 4000 };
    } else {
      v = {
        tone: 'warn', title: `${cp.label} is not open now`, name: p.name,
        detail: `Open ${fmtTime(cp.start)}\u2060–\u2060${fmtTime(cp.end)}, ${dayText(cp)}. It is now ${fmtTime(at)}.`, ms: 4000,
      };
    }
    sound.error();
  }
  // Typing the next name replaces the old query, even while the result is up.
  els.q.focus();
  els.q.select();
  await showResult(v);
  busy = false;
  if (document.activeElement !== els.q) {
    els.q.focus();
    els.q.select();
  }
}

// ---------- Keyboard ----------

function onSearchKey(e: KeyboardEvent) {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    if (!hits.length) return;
    sel = Math.min(hits.length - 1, Math.max(0, sel + (e.key === 'ArrowDown' ? 1 : -1)));
    renderResults(true);
  } else if (e.key === 'Enter') {
    e.preventDefault();
    if (!e.repeat && hits[sel]) void checkIn(hits[sel]);
  } else if (e.key === 'Escape') {
    e.preventDefault();
    setQuery('');
  }
}

function onGlobalKey(e: KeyboardEvent) {
  const overlay = document.querySelector<HTMLElement>('.result');
  if (overlay) {
    if (e.key === 'Enter' || e.key === 'Escape' || e.key === ' ') {
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) overlay.click();
    } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) {
      overlay.click(); // start the next search right away
    }
    return;
  }
  if (phase !== 'ready' || e.ctrlKey || e.metaKey || e.altKey) return;
  const t = e.target as HTMLElement;
  if (t === els.q || t instanceof HTMLInputElement || t instanceof HTMLSelectElement || t instanceof HTMLTextAreaElement) return;
  if (e.key === '/') {
    e.preventDefault();
    els.q.focus();
    els.q.select();
  } else if (e.key.length === 1 && e.key !== ' ') {
    els.q.focus();
    els.q.select();
  }
}

// ---------- Re-download ----------

async function redownload() {
  const msg = `Download all attendees and check-ins again?\n\nUnsynced check-ins on this ${DEVICE} are kept and will still sync.`;
  if (!confirm(msg)) return;
  els.redl.disabled = true;
  mount(els.redl, h('span', { class: 'spin', 'aria-hidden': 'true' }), 'Downloading');
  try {
    await sync.download();
    toast(`Downloaded ${num(st.people.size)} people.`, 'ok');
  } catch (e) {
    const text = e instanceof ApiError && e.status === 401 ? 'Session expired. Log in, then try again.' : `Download failed: ${(e as Error).message}`;
    toast(text, 'error', 5000);
  } finally {
    els.redl.disabled = false;
    mount(els.redl, 'Re-download all data');
  }
}

// ---------- Boot ----------

function onChange(data: boolean) {
  if (!data) {
    // Only the sync status moved: leave the list alone so nothing shifts under the mouse.
    renderTop();
    renderBanners();
    return;
  }
  if (phase === 'ready') {
    if (!cpById(cpId)) {
      const had = cpId;
      cpId = pickCp()?.id ?? 0;
      if (had && cpId) toast(`That counter was removed. Now on ${current()?.label}.`, 'warn', 5000);
    }
    if (query) runSearch(false);
  }
  render();
}

function fatal(msg: string) {
  mount(main, h('div', { class: 'boot' }, h('h1', null, 'Manual check-in cannot start'), h('p', { class: 'muted' }, msg)));
}

async function boot() {
  try {
    await openDb();
    fillState(st, await loadAll());
  } catch {
    fatal('This browser is blocking offline storage. Open this page in a normal (not private) Chrome, Edge or Firefox window.');
    return;
  }
  if (!st.meta.deviceId) {
    st.meta.deviceId = deviceId('desk');
    await putMeta({ deviceId: st.meta.deviceId }).catch(() => undefined);
  }
  sync = createSync(st, onChange);
  void navigator.storage?.persist?.().catch(() => undefined);

  const unlock = () => sound.unlock();
  addEventListener('pointerdown', unlock, { once: true });
  addEventListener('keydown', unlock, { once: true });
  document.addEventListener('keydown', onGlobalKey, true);
  syncBtn.addEventListener('click', () => void sync.now());
  byId('logout').addEventListener('click', () => {
    // Check-ins not synced yet stay on this laptop and go up after the next login here.
    const n = st.outbox.size;
    if (n && !confirm(`${n === 1 ? '1 check-in has' : `${n} check-ins have`} not been synced yet. Log out anyway? They stay on this ${DEVICE} and are sent after the next login here. Press Sync first if you are online.`)) return;
    leaving = true;
    void logOut('/manual');
  });
  addEventListener('beforeunload', (e) => {
    if (st.outbox.size && !leaving) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
  addEventListener('online', render);
  // The 24 h / 12 h switch: show every time anew.
  addEventListener('pv:clock', render);
  addEventListener('offline', render);
  setInterval(() => {
    renderTop();
    if (phase === 'ready') renderCp();
  }, 5000);

  if (!st.meta.bootAt) {
    sync.start();
    addEventListener('online', () => {
      if (phase === 'nodata') void firstRun();
    });
    await firstRun();
    return;
  }

  // Local data is here: show it now, check the session and sync in the background.
  enterReady();
  sync.start();
  try {
    const me = await api<Me>('/api/me', { noRedirect: true });
    st.meta.me = me;
    await putMeta({ me });
    renderTop();
    void sync.now();
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) return toLogin();
    sync.status.reach = e instanceof ApiError && e.status === 0 ? false : sync.status.reach;
    render();
  }
}

/** Keep /manual usable after a reload with no network: register the service worker and save this
 *  page plus every bundle it loaded, since the worker cannot see the first load. */
function cacheForOffline() {
  if (!('serviceWorker' in navigator) || !window.caches) return;
  navigator.serviceWorker.register('/sw.js', { scope: '/manual' }).catch(() => {});
  window.addEventListener('load', () => {
    const assets = performance
      .getEntriesByType('resource')
      .map((r) => new URL(r.name))
      .filter((u) => u.origin === location.origin && u.pathname.startsWith('/assets/'))
      .map((u) => u.pathname);
    void caches
      .open('pv-manual-v1')
      .then(async (c) => {
        await c.addAll(assets);
        const page = await fetch('/manual', { credentials: 'same-origin' });
        if (page.ok) await c.put('/manual', new Response(await page.blob(), { headers: { 'content-type': 'text/html; charset=utf-8' } }));
      })
      .catch(() => {});
  });
}

cacheForOffline();
void boot();

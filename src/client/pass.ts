// Attendee pass page. Inlined into one HTML document with a 30 KB budget:
// no lib.ts, no base.css, only what is needed from shared/core.

import qrcode from 'qrcode-generator';
import { KIND_LABEL, KIND_LETTER, fmtDay, maskToKinds, regCode, resultLine, todayIst, utcToIst, type LastScan } from '../shared/core';
import { clockTime as fmtTime } from '../shared/clock';
import type { PassData, PassStatus } from '../shared/api';
import { OFFLINE_ATTR, PASS_CACHE, passKey } from './pass/offline';
import './pass.css';

const $ = (id: string) => document.getElementById(id) as HTMLElement;
const swc = 'serviceWorker' in navigator ? navigator.serviceWorker : null;

// First visit has no service worker yet: keep an untouched copy of this document to save for offline use.
// Without the theme: the saved copy's own <head> script applies whatever is chosen when it is opened.
const snapshot = swc && !swc.controller ? '<!doctype html>' + document.documentElement.outerHTML.replace(' data-theme="dark"', '') : '';

type Saved = Omit<PassData, 'v' | 'last'>;

function loadData(): PassData | null {
  let d: PassData | null = null;
  try {
    d = JSON.parse($('pv-data').textContent || '');
  } catch {
    /* fall back to the saved copy */
  }
  const key = 'pv_pass_' + (d?.token || location.pathname.split('/')[2] || '');
  try {
    if (d?.token) {
      const s: Saved = {
        token: d.token, test: d.test, id: d.id, name: d.name, institution: d.institution ?? null, regs: d.regs, meals: d.meals,
        eventName: d.eventName, passUrl: d.passUrl,
      };
      localStorage.setItem(key, JSON.stringify(s));
    } else {
      const s = JSON.parse(localStorage.getItem(key) || 'null') as Saved | null;
      if (s?.token) d = { ...s, v: 0, last: null };
    }
  } catch {
    /* storage blocked */
  }
  return d?.token ? d : null;
}

// ---------- QR ----------

/** Inline SVG: ECC M, 4-module quiet zone, one path of horizontal runs. */
function qrSvg(text: string): { svg: string; size: number } {
  const q = qrcode(0, 'M');
  q.addData(text);
  q.make();
  const n = q.getModuleCount();
  const size = n + 8;
  let d = '';
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; ) {
      if (!q.isDark(y, x)) {
        x++;
        continue;
      }
      let w = 1;
      while (x + w < n && q.isDark(y, x + w)) w++;
      d += `M${x + 4} ${y + 4}h${w}v1h-${w}z`;
      x += w;
    }
  }
  return {
    size,
    svg: `<svg viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges" aria-hidden="true"><rect width="${size}" height="${size}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`,
  };
}

/** The width of the ticket (max 360 px), snapped to whole device pixels per module so edges stay sharp. */
function fitQr(svg: SVGSVGElement, modules: number) {
  const dpr = window.devicePixelRatio || 1;
  const want = Math.min((svg.parentElement as HTMLElement).clientWidth, 360);
  const px = (Math.max(1, Math.floor((want * dpr) / modules)) * modules) / dpr;
  svg.style.width = svg.style.height = px + 'px';
}

// ---------- Status ----------

type Tone = 'ok' | 'err' | 'warn';
const ICON: Record<Tone, string> = { ok: 'M4 12.5l5 5L20 6.5', err: 'M6 6l12 12M18 6L6 18', warn: 'M12 4v10M12 19v.5' };
const FRESH_MS = 5 * 60_000;

function el(tag: string, text: string) {
  const e = document.createElement(tag);
  e.textContent = text;
  return e;
}

/** "13:05", or "Thu 10 Dec 13:05" when it was not today. */
function when(t: number) {
  const date = utcToIst(t).date;
  return (date === todayIst() ? '' : fmtDay(date) + ' ') + fmtTime(t);
}

/** A quiet "Last scan" line under the pass. A new result pops up over the pass instead (popResult). */
function showLast(l: LastScan | null | undefined) {
  const st = $('st');
  if (!l) {
    st.className = 'st';
    st.textContent = 'Your scan results show up here.';
    return;
  }
  const tone: Tone = l.r === 'ok' ? 'ok' : l.r === 'no_window' ? 'warn' : 'err';
  const main = resultLine(l.r, l.k, l.l, { at: l.at, s: l.s, e: l.e, forKind: l.f, forVal: l.v });
  const meta = 'Last scan at ' + when(l.t);
  st.className = `st st-${tone}`;
  st.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${ICON[tone]}"/></svg>`;
  const box = document.createElement('div');
  box.appendChild(el('b', main));
  box.appendChild(el('span', meta));
  st.appendChild(box);
}

const isFresh = (l: LastScan | null | undefined) => !!l && Date.now() - l.t < FRESH_MS;

let popTimer = 0;
// The last result already shown as a pop-up on this phone, so reopening the pass does not repeat it.
const SEEN_KEY = 'pv_seen_' + location.pathname.split('/')[2];
function seen(l: LastScan): boolean {
  try {
    return localStorage.getItem(SEEN_KEY) === String(l.t);
  } catch {
    return false;
  }
}

/**
 * A scan that arrives while the pass is open pops up over it: the result, the counter's tag line,
 * and OK. It closes by itself after 20 s, so the QR is back for the next counter.
 */
function popResult(l: LastScan) {
  const d = $('pop') as HTMLDialogElement;
  if (typeof d.showModal !== 'function') return; // very old browsers: the line below still shows it
  try {
    localStorage.setItem(SEEN_KEY, String(l.t));
  } catch {
    /* storage blocked */
  }
  const tone: Tone = l.r === 'ok' ? 'ok' : l.r === 'no_window' ? 'warn' : 'err';
  d.className = `pop pop-${tone}`;
  d.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${ICON[tone]}"/></svg>`;
  const t = el('b', resultLine(l.r, l.k, l.l, { at: l.at, s: l.s, e: l.e, forKind: l.f, forVal: l.v }));
  t.id = 'pop-t';
  d.append(t);
  if (l.r === 'ok' && l.q) d.append(el('q', l.q));
  d.append(el('span', 'Scanned at ' + when(l.t)));
  const ok = el('button', 'OK') as HTMLButtonElement;
  ok.type = 'button';
  ok.addEventListener('click', () => d.close());
  d.append(ok);
  if (!d.open) d.showModal();
  clearTimeout(popTimer);
  popTimer = window.setTimeout(() => d.open && d.close(), 20_000);
}

// ---------- Watching for scans ----------
// While the pass is on screen it keeps one check open: the server answers as soon as a scan changes
// the pass, or after 20 s with nothing new, and the pass asks again straight away. A scan shows within
// a couple of seconds however long the pass has been open, at about 3 requests a minute. It rests
// while the screen is off or the pass is hidden, and after 30 minutes on screen (tap refresh, or
// turn the screen off and on, to start again).

const HOLD_S = 20;
const WATCH_MS = 30 * 60_000;

function startPolling(d: PassData) {
  let v = d.v;
  let since = Date.now();
  let timer = 0;
  let ctrl: AbortController | null = null;
  let fails = 0;

  const offline = (on: boolean) => {
    $('off').hidden = !on;
  };

  const stop = () => {
    clearTimeout(timer);
    const c = ctrl;
    ctrl = null;
    c?.abort();
  };

  const schedule = (ms: number) => {
    clearTimeout(timer);
    if (document.visibilityState !== 'visible') return;
    const on = Date.now() - since < WATCH_MS;
    $('rf').hidden = on;
    if (on) timer = window.setTimeout(poll, ms);
  };

  async function poll() {
    if (ctrl) return;
    const c = (ctrl = new AbortController());
    const to = setTimeout(() => c.abort(), (HOLD_S + 15) * 1000);
    let next = 0;
    try {
      const res = await fetch(`/api/pass/${encodeURIComponent(d.token)}/status?v=${v}&wait=${HOLD_S}`, { cache: 'no-store', signal: c.signal });
      if (res.status === 404) {
        since = 0; // pass removed: stop quietly
        return;
      }
      if (!res.ok) throw new Error(String(res.status));
      const s = (await res.json()) as PassStatus;
      fails = 0;
      offline(false);
      if (s.v !== v) {
        v = s.v;
        if (s.last !== undefined) {
          showLast(s.last);
          if (s.last && isFresh(s.last)) popResult(s.last);
          if (s.last) since = Date.now(); // keep watching: the next counter may be soon
        }
      }
    } catch {
      if (ctrl !== c) return; // stopped on purpose (hidden)
      fails++;
      offline(true);
      next = Math.min(2_000 * 2 ** Math.min(fails - 1, 4), 30_000); // 2, 4, 8, 16, 30 s
    } finally {
      clearTimeout(to);
      if (ctrl === c) {
        ctrl = null;
        schedule(next);
      }
    }
  }

  const restart = () => {
    since = Date.now();
    fails = 0;
    stop();
    void poll();
  };

  document.addEventListener('visibilitychange', () => (document.visibilityState === 'visible' ? restart() : stop()));
  addEventListener('pageshow', (e) => e.persisted && restart());
  addEventListener('online', () => void poll());
  $('rf').addEventListener('click', restart);
  offline(document.documentElement.hasAttribute(OFFLINE_ATTR));
  if (document.visibilityState === 'visible') void poll();
}

// ---------- Offline copy ----------

function registerOffline() {
  if (!swc) return;
  swc
    .register('/sw.js', { scope: '/p/' })
    .then(() => {
      // The worker caches later visits itself; save this first one from the snapshot.
      if (snapshot && 'caches' in window) {
        return caches
          .open(PASS_CACHE)
          .then((c) => c.put(passKey(location), new Response(snapshot, { headers: { 'content-type': 'text/html; charset=utf-8' } })));
      }
    })
    .catch(() => {
      /* offline copy is optional */
    });
}

// ---------- Dark mode ----------
// The lightbulb in the bar, as themeSwitch() in lib.ts (not imported: budget). The <head> applies a
// saved "dark" before first paint.

function themeSwitch(btn: HTMLElement) {
  const root = document.documentElement;
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  const light = meta?.content;
  const show = () => {
    const dark = root.dataset.theme === 'dark';
    btn.setAttribute('aria-pressed', String(dark));
    btn.title = dark ? 'Switch to light mode' : 'Switch to dark mode';
    if (meta && light) meta.content = dark ? getComputedStyle(document.body).backgroundColor : light;
  };
  btn.addEventListener('click', () => {
    const dark = root.dataset.theme !== 'dark';
    if (dark) root.dataset.theme = 'dark';
    else delete root.dataset.theme;
    try {
      localStorage.setItem('pv_theme', dark ? 'dark' : 'light');
    } catch {
      /* storage blocked: still switches this page */
    }
    show();
  });
  show();
}

// ---------- Boot ----------

themeSwitch($('theme'));

const data = loadData();
if (!data) {
  const main = document.querySelector('main') as HTMLElement;
  main.replaceChildren(el('h1', 'Pass not found'), el('p', 'Open the link from your email again. If it still fails, ask at the help desk.'));
} else {
  document.title = `${data.name} · ${data.eventName}`;
  $('ev').textContent = data.eventName;
  // A test pass says so plainly: a yellow pill with a flask, where real passes say "Entry pass".
  if (data.test) {
    const pk = $('pk');
    pk.className = 'test-pill';
    pk.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 3h6M10 3v6.5L4.6 18.3A1.8 1.8 0 0 0 6.2 21h11.6a1.8 1.8 0 0 0 1.6-2.7L14 9.5V3M7.5 14h9"/></svg>';
    pk.append('Test pass');
  }
  $('nm').textContent = data.name;
  if (data.institution) {
    $('co').textContent = data.institution;
    $('co').hidden = false;
  }
  if (data.id) {
    // Typed in by a volunteer when the QR will not scan.
    $('rcv').textContent = regCode(data.id);
    $('rc').hidden = false;
  }
  // One band per event this person can check in for, in that event's sign colour.
  const bands = $('bands');
  for (const k of maskToKinds(data.regs)) {
    // Meals on some days only (not on the quiz day for conference-only registrations), or on none.
    const days = data.meals?.[k];
    if (days && !days.length) continue;
    const li = document.createElement('li');
    li.className = 'k-' + k;
    const bul = el('i', KIND_LETTER[k]);
    bul.className = 'bul';
    bul.setAttribute('aria-hidden', 'true');
    li.append(bul, KIND_LABEL[k]);
    if (days) li.append(el('small', `${days.map(fmtDay).join(', ')} only`));
    bands.append(li);
  }

  const qr = $('qr');
  const { svg, size } = qrSvg(data.passUrl);
  qr.innerHTML = svg;
  const svgEl = qr.firstChild as SVGSVGElement;
  fitQr(svgEl, size);
  addEventListener('resize', () => fitQr(svgEl, size));

  showLast(data.last);
  // Opened soon after a scan that has not popped up on this phone yet: show it now, once.
  if (data.last && isFresh(data.last) && !seen(data.last)) popResult(data.last);
  // Tapping outside the pop-up card closes it.
  $('pop').addEventListener('click', (e) => {
    const d = e.currentTarget as HTMLDialogElement;
    const r = d.getBoundingClientRect();
    const ev = e as MouseEvent;
    if (ev.clientX < r.left || ev.clientX > r.right || ev.clientY < r.top || ev.clientY > r.bottom) d.close();
  });
  startPolling(data);
  addEventListener('load', registerOffline);
}

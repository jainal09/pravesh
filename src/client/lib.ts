// Shared browser helpers for the scanner, manual mode and dashboard.
// The pass page does NOT import this file (it has its own 30 KB budget).

export * from '../shared/core';
export * from '../shared/clock';
// On screen, times follow the device's 12/24-hour choice; fmtTime24 is for values (inputs, comparisons).
export { clockTime as fmtTime, clockTimeSec as fmtTimeSec } from '../shared/clock';
export { fmtTime as fmtTime24 } from '../shared/core';
import { clockPref, setClockPref, type Clock } from '../shared/clock';
import { SCANNER_VERSION } from '../shared/core';

type Child = Node | string | number | false | null | undefined | Child[];
type Attrs = Record<string, unknown> & { class?: string; style?: string };

/** Tiny DOM builder. Attributes starting with "on" become listeners; booleans toggle attributes. */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs?: Attrs | null, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v as EventListener);
      else if (k === 'value' && 'value' in el) (el as HTMLInputElement).value = String(v);
      else if (k === 'checked' && 'checked' in el) (el as HTMLInputElement).checked = Boolean(v);
      else el.setAttribute(k, v === true ? '' : String(v));
    }
  }
  append(el, children);
  return el;
}

function append(el: Node, children: Child[]) {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else el.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
  }
}

/** Replace all children of `el`. */
export function mount(el: Element, ...children: Child[]) {
  el.replaceChildren();
  append(el, children);
}

export const $ = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector(sel) as T;

// ---------- API ----------

export class ApiError extends Error {
  /** body: the whole JSON error response, for routes that send more than { error }. */
  constructor(public status: number, message: string, public body?: Record<string, unknown>) {
    super(message);
  }
}

export interface ApiOpts {
  method?: string;
  body?: unknown;
  timeout?: number; // ms, default 15000
  noRedirect?: boolean; // do not bounce to /login on 401
  signal?: AbortSignal;
}

/** JSON fetch with timeout. Throws ApiError (status 0 = network/timeout). */
export async function api<T>(path: string, opts: ApiOpts = {}): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeout ?? 15_000);
  opts.signal?.addEventListener('abort', () => ctrl.abort());
  let res: Response;
  try {
    res = await fetch(path, {
      method: opts.method ?? (opts.body === undefined ? 'GET' : 'POST'),
      // The page's scanner version: an older scanner page is sent to reload (see SCANNER_VERSION).
      headers: opts.body === undefined ? { 'x-pv-scanner': String(SCANNER_VERSION) } : { 'content-type': 'application/json', 'x-pv-scanner': String(SCANNER_VERSION) },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      credentials: 'same-origin',
      signal: ctrl.signal,
    });
  } catch {
    throw new ApiError(0, navigator.onLine ? 'No response from the server.' : 'No connection.');
  } finally {
    clearTimeout(timer);
  }
  if (res.status === 401 && !opts.noRedirect) {
    location.href = '/login?next=' + encodeURIComponent(location.pathname + location.hash);
    throw new ApiError(401, 'Please log in again.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, (data as { error?: string }).error ?? `Request failed (${res.status}).`, data as Record<string, unknown>);
  return data as T;
}

// ---------- Identity ----------

export function uuid(): string {
  if (crypto.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const x = Array.from(b, (v) => v.toString(16).padStart(2, '0')).join('');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

/** Stable per-browser id, e.g. "scan-7f3a". Shown on the dashboard as the device. */
export function deviceId(prefix = 'dev'): string {
  const key = 'pv_device';
  let id = localStorage.getItem(key);
  if (!id) {
    id = `${prefix}-${uuid().slice(0, 4)}`;
    localStorage.setItem(key, id);
  }
  return id;
}

// ---------- Sound and haptics (Web Audio, no files) ----------

let ctx: AudioContext | null = null;

export const sound = {
  /** Call from the first user tap; browsers block audio before that. */
  unlock() {
    if (!ctx) {
      const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (AC) ctx = new AC();
    }
    void ctx?.resume();
  },
  ok() {
    tone(1320, 0.07, 'sine', 0.18);
  },
  error() {
    tone(220, 0.16, 'square', 0.12);
    tone(165, 0.22, 'square', 0.12, 0.2);
    vibrate([180, 80, 180]);
  },
  warn() {
    tone(440, 0.12, 'triangle', 0.15);
  },
};

function tone(freq: number, dur: number, type: OscillatorType, vol: number, delay = 0) {
  if (!ctx) return;
  const t = ctx.currentTime + delay;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = type;
  osc.frequency.value = freq;
  gain.gain.setValueAtTime(vol, t);
  gain.gain.exponentialRampToValueAtTime(0.001, t + dur);
  osc.connect(gain).connect(ctx.destination);
  osc.start(t);
  osc.stop(t + dur + 0.02);
}

export function vibrate(pattern: number | number[]) {
  try {
    navigator.vibrate?.(pattern);
  } catch {
    /* not supported */
  }
}

// ---------- Full-screen result (scanner and manual mode) ----------

export type Tone = 'ok' | 'error' | 'warn';

const ICONS: Record<Tone, string> = {
  ok: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12.5l5 5L20 6.5" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  error: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"/></svg>',
  warn: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v10M12 19v.5" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"/></svg>',
};

export interface ResultView {
  tone: Tone;
  title: string; // "Checked in", "Already had lunch at 12:41", "Invalid pass"
  name?: string;
  detail?: string; // checkpoint label, who scanned before, window times
  ms?: number; // auto-hide after, default 1800; 0 = until tapped
}

let overlay: HTMLElement | null = null;

/** Show a full-screen status. Resolves when it is dismissed (tap or timeout). Plays no sound. */
export function showResult(v: ResultView): Promise<void> {
  overlay?.remove();
  const el = h('div', { class: `result result-${v.tone}`, role: 'alert', 'aria-live': 'assertive' });
  const icon = h('div', { class: 'result-icon' });
  icon.innerHTML = ICONS[v.tone];
  el.append(icon, h('div', { class: 'result-title' }, v.title));
  if (v.name) el.append(h('div', { class: 'result-name' }, v.name));
  if (v.detail) el.append(h('div', { class: 'result-detail' }, v.detail));
  el.append(h('div', { class: 'result-hint' }, 'Tap to continue'));
  document.body.append(el);
  overlay = el;
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      el.remove();
      if (overlay === el) overlay = null;
      resolve();
    };
    const ms = v.ms ?? 1800;
    const timer = ms > 0 ? setTimeout(done, ms) : 0;
    el.addEventListener('click', done, { once: true });
  });
}

/** Small transient message at the bottom of the screen. */
export function toast(msg: string, tone: Tone | 'info' = 'info', ms = 3000) {
  const el = h('div', { class: `toast toast-${tone}`, role: 'status' }, msg);
  document.body.append(el);
  setTimeout(() => el.remove(), ms);
}

// ---------- Dark mode ----------
// Light by default. The lightbulb button switches to dark and back; the choice is kept per device.
// The page's <head> applies a saved "dark" before first paint, so this only keeps things in step.

/** Wire up the lightbulb button (#theme in the page): sets data-theme on <html> and remembers it. */
const EYE = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';
const EYE_OFF = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 3l18 18"/><path d="M10.6 5.1A10.4 10.4 0 0 1 12 5c6.4 0 10 7 10 7a17.6 17.6 0 0 1-3.2 4.1M6.6 6.6C3.9 8.3 2 12 2 12s3.6 7 10 7a10 10 0 0 0 5.4-1.6"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>';

/**
 * An eye button inside a password box that shows or hides what was typed. Wraps the input in place
 * if it is already on the page; returns the wrapper to put on the page otherwise.
 */
export function passwordEye(input: HTMLInputElement): HTMLElement {
  const wrap = document.createElement('span');
  wrap.className = 'pw-field';
  if (input.parentNode) input.replaceWith(wrap);
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'pw-eye';
  const set = (shown: boolean) => {
    input.type = shown ? 'text' : 'password';
    btn.innerHTML = shown ? EYE_OFF : EYE;
    btn.setAttribute('aria-label', shown ? 'Hide password' : 'Show password');
    btn.setAttribute('aria-pressed', String(shown));
    btn.title = shown ? 'Hide password' : 'Show password';
  };
  set(false);
  btn.addEventListener('click', () => {
    set(input.type === 'password');
    input.focus();
  });
  // A shown password goes back to dots when its form is sent.
  addEventListener('submit', (e) => {
    if (e.target instanceof Node && e.target.contains(input)) set(false);
  }, true);
  wrap.append(input, btn);
  return wrap;
}

/** The "24 h | 12 h" switch: one choice per device that every screen follows. */
export function clockSwitch(): HTMLElement {
  const btn = (c: Clock, label: string) => {
    const b = h('button', { type: 'button', class: 'seg-btn' }, label);
    b.onclick = () => setClockPref(c);
    return b;
  };
  const b24 = btn('24', '24 h');
  const b12 = btn('12', '12 h');
  const show = () => {
    const c = clockPref();
    b24.setAttribute('aria-pressed', String(c === '24'));
    b12.setAttribute('aria-pressed', String(c === '12'));
  };
  show();
  addEventListener('pv:clock', show);
  return h('span', { class: 'seg', role: 'group', 'aria-label': 'Time format', title: 'How times show on this device' }, b24, b12);
}

export function themeSwitch(btn: HTMLElement) {
  const root = document.documentElement;
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  const light = meta?.content;
  const show = () => {
    const dark = root.dataset.theme === 'dark';
    btn.setAttribute('aria-pressed', String(dark));
    btn.title = dark ? 'Switch to light mode' : 'Switch to dark mode';
    // The phone's browser bar follows the page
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

// ---------- Tips ----------
// A few chips on a page the first time someone opens it: "Click a college to see everyone from it".
// Clicking one points at what it talks about; ✕ hides it on this device. The guide is at /help.

export interface Tip {
  id: string; // unique within the page
  text: string;
  target?: string; // CSS selector of what the tip is about: clicking scrolls to it and makes it blink
  href?: string; // or a page to go to
}

const TIPS_KEY = 'pv_tips';

export function dismissedTips(): Set<string> {
  try {
    const v = JSON.parse(localStorage.getItem(TIPS_KEY) || '[]') as unknown;
    return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}

function dismissTip(key: string) {
  const s = dismissedTips();
  s.add(key);
  try {
    localStorage.setItem(TIPS_KEY, JSON.stringify([...s]));
  } catch {
    /* storage blocked: it comes back next time */
  }
}

/** Which tips of a page are still to show (by "page.id"). */
export const openTips = (page: string, list: Tip[], dismissed: Set<string>) => list.filter((t) => !dismissed.has(`${page}.${t.id}`));

/** Scroll to an element and make it blink, so a tip shows what it means. */
function point(selector: string) {
  const el = document.querySelector<HTMLElement>(selector);
  if (!el) return;
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
  el.scrollIntoView({ block: 'center', behavior: calm ? 'auto' : 'smooth' });
  el.classList.remove('tip-flash');
  void el.offsetWidth; // restart the blink
  el.classList.add('tip-flash');
  setTimeout(() => el.classList.remove('tip-flash'), 1600);
  if (el.matches('a[href], button, input, select, textarea')) el.focus({ preventScroll: true });
}

/** The tips row for a page, or null once they are all hidden. `help` is the guide section for this page. */
export function tips(page: string, list: Tip[], help = '/help'): HTMLElement | null {
  const open = openTips(page, list, dismissedTips());
  if (!open.length) return null;
  const row = h('div', { class: 'tips', role: 'note', 'aria-label': 'Tips' });
  for (const t of open) {
    const go = t.target || t.href
      ? h('button', { type: 'button', class: 'tip-go', title: t.href ? 'Go there' : 'Show me' }, t.text)
      : h('span', { class: 'tip-go' }, t.text);
    if (t.target || t.href) go.addEventListener('click', () => (t.href ? (location.href = t.href) : point(t.target!)));
    const chip = h('span', { class: 'tip' }, go);
    chip.append(
      h('button', {
        type: 'button', class: 'tip-x', title: 'Hide this tip', 'aria-label': `Hide this tip: ${t.text}`,
        onclick: () => {
          dismissTip(`${page}.${t.id}`);
          chip.remove();
          if (!row.querySelector('.tip')) row.remove();
        },
      }, '✕'),
    );
    row.append(chip);
  }
  row.append(h('a', { class: 'tip-help', href: help }, 'Help'));
  return row;
}

// ---------- Formatting ----------

/** "just now", "2 min ago", "1 h ago". */
/** Ends this session and opens the login page. If the call fails, the cookie still expires by itself. */
export async function logOut(next?: string): Promise<void> {
  try {
    await api('/api/logout', { method: 'POST', body: {}, noRedirect: true });
  } catch {
    // leave anyway
  }
  location.href = next ? `/login?next=${encodeURIComponent(next)}` : '/login';
}

export function relTime(ms: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 10) return 'just now';
  if (s < 60) return `${s} s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  return `${Math.round(m / 60)} h ago`;
}

/** The logo mark as inline SVG markup (doorway around a QR finder square). */
export const LOGO_SVG =
  '<svg viewBox="0 0 32 32" aria-hidden="true" class="logo"><path d="M6.5 30V13.5a9.5 9.5 0 0 1 19 0V30" fill="none" stroke="var(--accent)" stroke-width="3"/><rect x="11.25" y="15.25" width="9.5" height="9.5" fill="none" stroke="currentColor" stroke-width="2.5"/><rect x="14.5" y="18.5" width="3" height="3" fill="currentColor"/></svg>';

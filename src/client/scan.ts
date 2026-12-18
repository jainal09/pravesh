// Scanner: pick a checkpoint, read QR codes with the rear camera, ask the server, show the answer.

import './base.css';
import './scan.css';
import {
  $, api, ApiError, CODE_PREFIX, deviceId, scannerWindow, windowOrder, type ScannerChoice, fmtDay, fmtTime, h, isMeal, KIND_LABEL, KIND_LETTER, mount, resultLine, showResult, sound, toast, idFromCode, regCode, themeSwitch, logOut, todayIst, tokenFromQr, utcToIst, uuid, type ApiOpts, type ResultView, type Tone, tips,
} from './lib';
import type { Checkpoint, CheckpointsResponse, Day, Me, ScanRequest, ScanResponse } from '../shared/api';
import { Camera, CameraError, hasNativeQr, loadJsqr, type CameraProblem } from './scan/camera';
import { dayOf, openPicker, windowState, windowText } from './scan/checkpoints';

const LS_CP = 'pv_scan_cp';
const LS_COUNT = 'pv_scan_count';
const SAME_QR_MS = 3000; // ignore the same code for this long after it was last seen
const SCAN_TIMEOUT = 6000;
const CP_REFRESH = 15 * 60_000;

const PATHS: Record<Tone, string> = {
  ok: 'M4 12.5l5 5L20 6.5',
  error: 'M6 6l12 12M18 6L6 18',
  warn: 'M12 4v10M12 19v.5',
};

function icon(kind: Tone | 'dot') {
  const s = h('span', { class: `ico ico-${kind}` });
  s.innerHTML =
    kind === 'dot'
      ? '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="6"/></svg>'
      : `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${PATHS[kind]}"/></svg>`;
  return s;
}

const stage = $('#stage');
const panel = $('#panel');
const camera = new Camera($<HTMLVideoElement>('#video'));
const dev = deviceId('scan');
themeSwitch($('#theme'));
$('#logout').addEventListener('click', () => void logOut());

let days: Day[] = [];
let list: Checkpoint[] = [];
let sel: Checkpoint | null = null;
let skew = 0; // server time minus device time
let loadedAt = 0;
let panelMode: 'loading' | 'start' | 'problem' | 'error' = 'loading';
let wantLive = false;
let starting = false;
let busy = false;
let pickerOpen = false;
let isAdmin = false;
let codeOpen = false;
let lastText = '';
let lastSeen = 0;
let resumedAt = 0;
let sameHintAt = 0;

const now = () => Date.now() + skew;

// ---------- Status strip ----------

function conn(ms: number | null) {
  const el = $('#conn');
  if (ms === null) {
    el.className = 'conn conn-off';
    el.textContent = 'Offline';
    return;
  }
  el.className = 'conn ' + (ms < 800 ? 'conn-ok' : ms < 2500 ? 'conn-slow' : 'conn-bad');
  el.textContent = `${Math.round(ms)} ms`;
}

/** api() plus latency tracking for the connection indicator. */
async function call<T>(path: string, opts: ApiOpts = {}): Promise<T> {
  const t0 = performance.now();
  try {
    const res = await api<T>(path, opts);
    conn(performance.now() - t0);
    return res;
  } catch (e) {
    if (e instanceof ApiError && !opts.signal?.aborted) conn(e.status === 0 ? null : performance.now() - t0);
    throw e;
  }
}

/** Scans answered by the server on this device today (IST). */
function counter(add = 0) {
  const d = todayIst(now());
  let c = { d, n: 0 };
  try {
    const saved = JSON.parse(localStorage.getItem(LS_COUNT) || 'null');
    if (saved?.d === d) c = saved;
    if (add) {
      c.n += add;
      localStorage.setItem(LS_COUNT, JSON.stringify(c));
    }
  } catch {
    /* storage blocked */
  }
  $('#count').textContent = `${c.n} scan${c.n === 1 ? '' : 's'} today`;
  $('#count').title = 'Scans on this phone today';
}

// ---------- Checkpoint header ----------

/** The window this phone is on and when it was chosen (an older phone kept only the id). */
function kept(): ScannerChoice | undefined {
  try {
    const v = JSON.parse(localStorage.getItem(LS_CP) || 'null') as unknown;
    if (typeof v === 'number' && v > 0) return { id: v, at: 0 };
    const o = v as { id?: unknown; at?: unknown } | null;
    if (o && typeof o.id === 'number' && o.id > 0) return { id: o.id, at: Number(o.at) || 0 };
  } catch {
    // nothing kept
  }
  return undefined;
}

/** The volunteer chose this window: kept until it ends, on this phone, for today. */
function choose(id: number) {
  localStorage.setItem(LS_CP, JSON.stringify({ id, at: now() }));
}

/** What to scan for now (see scannerWindow), with the list in the organisers' order. */
const pickWindow = () => scannerWindow([...list].sort(windowOrder), now(), kept());

let endTimer: ReturnType<typeof setTimeout> | undefined;
/** Look again right when the current window ends, not up to 20 seconds later. */
function armEnd() {
  clearTimeout(endTimer);
  if (!sel) return;
  const ms = sel.end - now() + 500;
  if (ms > 0 && ms < 12 * 3600_000) endTimer = setTimeout(followWindows, ms);
}

// The windows this phone last asked about: closing the question does not bring it straight back.
let askedFor = '';

/**
 * Follow the windows: stay on the chosen one; when it ends, move on and say so; when several windows
 * run at once and nothing was chosen today, ask which counter this is (no scans count until then).
 */
function followWindows() {
  if (pickerOpen || !list.length) return;
  const p = pickWindow();
  if ('use' in p) {
    askedFor = '';
    const was = sel;
    sel = p.use; // also the refreshed copy when the times were edited
    armEnd();
    renderHeader();
    if (was?.id === p.use.id) return;
    if (panelMode === 'start') showStart();
    if (was) {
      const ended = list.some((c) => c.id === was.id && c.end <= now());
      toast(ended ? `${was.label} has closed. Now scanning for ${p.use.label}.` : `Now scanning for ${p.use.label}.`, 'info', 8000);
      const sign = document.getElementById('cp');
      sign?.classList.remove('cp-moved');
      void sign?.offsetWidth; // restart the animation
      sign?.classList.add('cp-moved');
    }
    return;
  }
  if ('ask' in p) {
    if (sel) {
      sel = null;
      armEnd();
      renderHeader();
      if (panelMode === 'start') showStart();
    }
    const key = p.ask.map((c) => c.id).join(',');
    if (askedFor !== key) {
      askedFor = key;
      openChooser(p.ask);
    }
  }
}

function renderHeader() {
  const label = $('#cp-label');
  const meta = $('#cp-meta');
  const bul = $('#cp-bul');
  // The page takes the colour of the event being scanned: the counter sign and the start button.
  document.body.className = sel ? `scan k-${sel.kind}` : 'scan';
  bul.classList.toggle('hidden', !sel);
  // Nothing to change to until the organisers add the event times.
  $('.cp-change').classList.toggle('hidden', !list.length);
  if (!sel) {
    label.textContent = list.length ? 'Choose your counter' : 'Not set up yet';
    mount(meta, list.length ? 'Tap here to pick where you are scanning' : 'The event days and times have not been added');
    return;
  }
  const st = windowState(sel, now());
  bul.textContent = KIND_LETTER[sel.kind];
  label.textContent = sel.label;
  mount(
    meta,
    h('span', { class: `cp-state ${st.open ? 'is-open' : 'is-closed'}` }, st.text),
    // The date only when it is not today, so the line stays short
    h('span', { class: 'num' }, dayOf(sel, days) === todayIst(now()) ? windowText(sel) : `${windowText(sel)}, ${fmtDay(dayOf(sel, days))}`),
  );
}

async function loadCheckpoints() {
  const r = await call<CheckpointsResponse>('/api/checkpoints');
  skew = r.now - Date.now();
  loadedAt = Date.now();
  days = r.days;
  list = r.checkpoints;
  showPractice(r.practiceAt);
  // The window chosen today stays until it ends; else the one open now, or ask when several are.
  sel = sel && list.find((c) => c.id === sel?.id) ? sel : null;
  followWindows();
  renderHeader();
  if (panelMode === 'start') showStart();
}

/** The sign or a button: choose the counter (asking which one, when several run at once and none is chosen). */
function changeCheckpoint() {
  const p = list.length && !sel ? pickWindow() : null;
  openChooser(p && 'ask' in p ? p.ask : undefined);
}

function openChooser(ask?: Checkpoint[]) {
  if (pickerOpen) return;
  pickerOpen = true;
  setBusy(busy);
  openPicker({
    days,
    list,
    selectedId: sel?.id,
    now: now(),
    ask,
    onPick: (c) => {
      sel = list.find((x) => x.id === c.id) ?? c; // the list may have been refreshed while the picker was open
      choose(c.id); // kept until this window ends
      askedFor = '';
      armEnd();
      renderHeader();
      if (panelMode === 'start') showStart();
      toast(`Scanning for ${c.label}`, 'info', 1600);
    },
    onClose: () => {
      pickerOpen = false;
      setBusy(busy);
    },
  });
  // Windows may have been edited on the dashboard; refresh for next time.
  if (Date.now() - loadedAt > 30_000) loadCheckpoints().catch(() => {});
}

// ---------- Panels over the camera area ----------

function showPanel(mode: typeof panelMode, ...children: Parameters<typeof mount>[1][]) {
  panelMode = mode;
  stage.classList.remove('live');
  panel.classList.remove('hidden');
  mount(panel, h('div', { class: `pn pn-${mode}` }, children));
}

function showStart(hint?: string) {
  if (!list.length) {
    showPanel(
      'start',
      h('p', { class: 'pn-for' }, 'Scanning is not set up yet'),
      h(
        'p',
        { class: 'pn-hint' },
        isAdmin
          ? 'Add the event days and counter times on the dashboard, under Windows. Then tap Try again.'
          : 'The organisers still need to add the event days and counter times. Ask one of them, then tap Try again.',
      ),
      isAdmin ? h('a', { class: 'btn btn-primary btn-lg btn-block', href: '/admin#/windows' }, 'Add event times') : null,
      h('button', { type: 'button', class: 'btn btn-lg btn-block', onclick: () => location.reload() }, 'Try again'),
    );
    return;
  }
  showPanel(
    'start',
    sel ? h('p', { class: 'pn-for' }, 'Scanning for ', h('strong', null, sel.label)) : h('p', { class: 'pn-for' }, 'Choose your counter to start'),
    sel
      ? h('button', { type: 'button', class: 'btn btn-primary btn-lg btn-block pn-go', onclick: start }, 'Start scanning')
      : h('button', { type: 'button', class: 'btn btn-primary btn-lg btn-block pn-go', onclick: () => changeCheckpoint() }, 'Choose your counter'),
    h('p', { class: 'pn-hint' }, hint ?? 'Opens the rear camera. Hold each pass inside the frame.'),
    h('a', { class: 'pn-help', href: '/help#scanner' }, 'How to use the scanner'),
  );
}

const PROBLEMS: Record<CameraProblem, [string, string]> = {
  denied: ['Camera blocked', 'Allow camera access for this site in your browser settings, then tap Try again.'],
  none: ['No camera found', 'This device has no camera we can use. Type registration codes instead, or use manual check-in on the help desk laptop.'],
  busy: ['Camera in use', 'Another app is using the camera. Close it, then tap Try again.'],
  unsupported: ['Camera not available', 'This browser cannot open the camera. Use Chrome or Safari.'],
  decoder: ['QR reader did not load', 'The connection dropped while loading. Tap Try again.'],
  other: ['Camera did not start', 'Tap Try again. If it keeps failing, type registration codes instead.'],
};

function showProblem(kind: CameraProblem) {
  const [title, text] = PROBLEMS[kind];
  showPanel(
    'problem',
    h('div', { class: 'pn-title', role: 'alert' }, icon('warn'), h('h2', null, title)),
    h('p', { class: 'pn-hint' }, text),
    h('button', { type: 'button', class: 'btn btn-primary btn-lg btn-block', onclick: start }, 'Try again'),
    h('button', { type: 'button', class: 'btn btn-lg btn-block', onclick: openCode }, 'Enter registration code'),
    h('a', { class: 'btn btn-lg btn-block', href: '/manual' }, 'Manual check-in'),
  );
}

function showLoadError(e: unknown) {
  const offline = !(e instanceof ApiError) || e.status === 0;
  showPanel(
    'error',
    h('div', { class: 'pn-title', role: 'alert' }, icon('warn'), h('h2', null, offline ? 'No connection' : 'Could not load')),
    h('p', { class: 'pn-hint' }, offline ? 'Check mobile data, then try again. Manual check-in works offline on the help desk laptop.' : (e as Error).message),
    h('button', { type: 'button', class: 'btn btn-primary btn-lg btn-block', onclick: init }, 'Try again'),
    h('a', { class: 'btn btn-lg btn-block', href: '/manual' }, 'Manual check-in'),
  );
}

// ---------- Camera ----------

let lock: WakeLockSentinel | null = null;

async function wake(on: boolean) {
  if (!('wakeLock' in navigator)) return;
  if (!on) {
    const l = lock;
    lock = null;
    await l?.release().catch(() => {});
    return;
  }
  if (lock) return;
  try {
    lock = await navigator.wakeLock.request('screen');
    lock.addEventListener('release', () => (lock = null));
  } catch {
    /* not allowed right now (battery saver, hidden page) */
  }
}

async function start() {
  if (starting || !sel) return;
  sound.unlock();
  starting = true;
  wantLive = true;
  showPanel('loading', h('p', { class: 'pn-hint' }, 'Starting camera…'));
  try {
    await camera.start();
    if (camera.live) {
      stage.classList.add('live');
      panel.classList.add('hidden');
      void wake(true);
    }
  } catch (e) {
    wantLive = false;
    showProblem(e instanceof CameraError ? e.kind : 'other');
  } finally {
    starting = false;
  }
}

camera.onEnded = () => {
  wantLive = false;
  void wake(false);
  showStart('The camera stopped. Tap Start scanning to go on.');
};

function setBusy(b: boolean) {
  busy = b;
  camera.paused = b || pickerOpen || codeOpen;
}

camera.onCode = (text) => {
  const t = Date.now();
  const same = text === lastText && t - lastSeen < SAME_QR_MS;
  lastText = text;
  lastSeen = t;
  if (busy) return;
  if (same) {
    // The pass just scanned is still in front of the camera: say why nothing happens.
    if (t - resumedAt > 1500 && t - sameHintAt > 6000) {
      sameHintAt = t;
      toast('Same pass still in view. Move it away to scan it again.', 'info', 2500);
    }
    return;
  }
  const token = tokenFromQr(text);
  if (!token) {
    toast('Not a pass QR code', 'warn', 2000);
    return;
  }
  if (pending?.req.token === token) return; // already retrying this one
  void submit({ token });
};

// ---------- Scan request with retry ----------

interface Job {
  req: ScanRequest;
  ctrl: AbortController;
  tries: number;
}
let pending: Job | null = null;

/** Resolves after `ms`, or sooner when the network comes back or the job is cancelled. */
function wait(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const end = () => {
      clearTimeout(timer);
      removeEventListener('online', end);
      signal.removeEventListener('abort', end);
      resolve();
    };
    const timer = setTimeout(end, ms);
    addEventListener('online', end);
    signal.addEventListener('abort', end);
  });
}

function showRetry(job: Job | null) {
  const net = $('#net');
  if (!job) {
    net.classList.add('hidden');
    return;
  }
  mount(
    net,
    icon('warn'),
    h(
      'div',
      { class: 'net-text' },
      h('strong', null, 'No connection, retrying…'),
      h('span', { class: 'small' }, `Attempt ${job.tries + 1}. `, h('a', { href: '/manual' }, 'Use manual check-in on the help desk laptop')),
    ),
    h('button', { type: 'button', class: 'btn btn-sm', onclick: cancelRetry }, 'Cancel'),
  );
  net.classList.remove('hidden');
}

function cancelRetry() {
  pending?.ctrl.abort();
  pending = null;
  showRetry(null);
  resume();
}

function resume() {
  lastSeen = resumedAt = Date.now();
  setBusy(false);
}

let practiceAt: number | null = null;

/**
 * A strip under the sign while the practice clock is on (Test passes page). Organisers can turn it
 * off right here; volunteers are told who can. It also turns itself off at midnight.
 */
function showPractice(at: number | null) {
  practiceAt = at;
  let el = document.getElementById('practice');
  if (!at) return el?.remove();
  if (!el) {
    el = h('div', { id: 'practice', class: 'practice', role: 'status' });
    $('#cp').after(el);
  }
  const off = h('button', { class: 'practice-off', type: 'button' }, 'Turn off');
  off.onclick = async () => {
    off.disabled = true;
    try {
      await call('/api/admin/practice', { method: 'PUT', body: { at: null } });
      showPractice(null);
      toast('Practice clock off', 'ok');
    } catch (e) {
      off.disabled = false;
      toast(e instanceof Error ? e.message : 'Could not turn it off', 'error');
    }
  };
  mount(
    el,
    h('span', null, `Practice clock on: test passes are checked as if it were ${fmtDay(utcToIst(at).date)}, ${fmtTime(at)}. Real passes use the real time.`),
    isAdmin ? off : h('span', { class: 'practice-who' }, 'An organiser can turn it off on Test passes.'),
  );
}

/** Who to check in: the pass token from a QR, or a registration code typed in. */
type Who = { token: string } | { code: number };

async function submit(who: Who) {
  if (!sel) {
    toast('Choose your counter first', 'warn');
    return;
  }
  pending?.ctrl.abort();
  const job: Job = {
    req: { scanId: uuid(), ...who, checkpointId: sel.id, deviceId: dev, clientTime: Date.now() },
    ctrl: new AbortController(),
    tries: 0,
  };
  pending = job;
  setBusy(true);
  let delay = 1000;
  for (;;) {
    let res: ScanResponse;
    try {
      res = await call<ScanResponse>('/api/scan', { body: job.req, timeout: SCAN_TIMEOUT, signal: job.ctrl.signal });
    } catch (e) {
      if (pending !== job) return; // cancelled, or another pass was scanned meanwhile
      const status = e instanceof ApiError ? e.status : 0;
      if (status === 0 || status === 429 || status >= 500) {
        // Same scanId on every retry, so the server records it once.
        job.tries++;
        showRetry(job);
        setBusy(false); // the next person can be scanned meanwhile
        await wait(delay, job.ctrl.signal);
        if (pending !== job) return;
        delay = Math.min(delay * 2, 8000);
        continue;
      }
      pending = null;
      showRetry(null);
      if (status === 401) return; // api() is sending us to /login
      if (status === 409) {
        await loadCheckpoints().catch(() => {});
        toast('That counter was removed. Choose another.', 'warn', 4000);
        resume();
        changeCheckpoint();
        return;
      }
      sound.error();
      await showResult({ tone: 'error', title: 'Scan failed', detail: (e as Error).message, ms: 2500 });
      resume();
      return;
    }
    if (pending !== job) return;
    pending = null;
    showRetry(null);
    setBusy(true);
    skew = res.serverTime - Date.now();
    await present(res, job.req.token ? undefined : job.req.code);
    resume();
    return;
  }
}

// ---------- Results ----------

/** "Open 07:45–09:20" (+ the day when it is not today). The times never break across lines. */
function noWindowLine(r: ScanResponse) {
  if (!r.start || !r.end) return 'Not open at this time';
  const times = `${fmtTime(r.start)}\u2060–\u2060${fmtTime(r.end)}`;
  const date = utcToIst(r.start).date;
  return date === todayIst(now()) ? `Open today ${times}` : `Open ${times} on ${fmtDay(date).replace(/ /g, '\u00a0')}`;
}

function view(r: ScanResponse, code?: number): ResultView {
  const meal = isMeal(r.kind);
  switch (r.result) {
    case 'ok':
      return { tone: 'ok', title: meal ? 'Enjoy your meal' : 'Checked in', name: r.name, detail: r.label, ms: 1800 };
    case 'duplicate': {
      const when = [r.at ? `at ${fmtTime(r.at)}` : '', r.by ? `by ${r.by}` : ''].filter(Boolean).join(' · ');
      return {
        tone: 'error',
        title: meal ? `Already had ${r.label.toLowerCase()}` : 'Already checked in',
        name: r.name,
        detail: when || r.label,
        ms: 2500,
      };
    }
    case 'not_eligible':
      return { tone: 'error', title: resultLine('not_eligible', r.kind, r.label, { forKind: r.forKind, forVal: r.forVal }), name: r.name, detail: r.label, ms: 2500 };
    case 'cancelled':
      return { tone: 'error', title: 'Registration cancelled', name: r.name, detail: 'Send them to the help desk.', ms: 3000 };
    case 'no_window':
      return { tone: 'warn', title: `${r.label} is not open now`, name: r.name, detail: noWindowLine(r), ms: 2500 };
    default:
      return code
        ? { tone: 'error', title: 'Code not found', detail: `No one has registration code ${regCode(code)}. Check the number, or send them to the help desk.`, ms: 3000 }
        : { tone: 'error', title: 'Invalid pass', detail: 'Not on the registration list. Send them to the help desk.', ms: 2500 };
  }
}

async function present(r: ScanResponse, code?: number) {
  // Keep the local copy in step with what the server just told us.
  const c = list.find((x) => x.id === r.checkpointId);
  if (c) {
    c.label = r.label;
    if (r.start && r.end) {
      c.start = r.start;
      c.end = r.end;
    }
    if (c === sel) renderHeader();
  }
  const v = view(r, code);
  if (v.tone === 'ok') sound.ok();
  else sound.error();
  if (!r.replay) counter(1);
  mount(
    $('#last'),
    icon(v.tone),
    h('span', { class: 'last-name' }, v.name ?? 'Unknown pass'),
    h('span', { class: 'last-what' }, `${v.title} · ${fmtTime(now())}`),
  );
  await showResult(v);
}

// ---------- Manual code entry ----------

function openCode() {
  if (codeOpen) return;
  sound.unlock();
  codeOpen = true;
  setBusy(busy);
  const close = () => {
    sheet.remove();
    codeOpen = false;
    setBusy(busy);
  };
  const input = h('input', {
    type: 'text',
    id: 'code-in',
    inputmode: 'numeric', // number pad; letters are dropped as typed, a pasted pass link still works
    autocomplete: 'off',
    autocapitalize: 'off',
    autocorrect: 'off',
    spellcheck: 'false',
    enterkeyhint: 'go',
    placeholder: '0123',
  });
  // Digits only, as typed. A pasted pass link (or its long code) is kept as it is.
  input.addEventListener('input', () => {
    const v = input.value;
    if (/\/p\/|^[A-Za-z0-9_-]{16,}$/.test(v.trim())) return;
    const digits = v.replace(/\D/g, '').slice(0, 9);
    if (digits !== v) input.value = digits;
  });
  const err = h('p', { class: 'code-err', role: 'alert' });
  const form = h(
    'form',
    {
      class: 'sheet-body code-form',
      onsubmit: (e: Event) => {
        e.preventDefault();
        const code = idFromCode(input.value);
        const token = code ? null : tokenFromQr(input.value);
        if (!code && !token) {
          err.textContent = 'Type the digits after QC- under the QR on their pass, e.g. 0123, or paste their pass link.';
          return;
        }
        close();
        void submit(code ? { code } : { token: token! });
      },
    },
    h('label', { for: 'code-in' }, 'The registration code under the QR on their pass'),
    // QC- is printed on every pass; only the digits are typed.
    h('div', { class: 'code-field' }, h('span', { class: 'code-pre', 'aria-hidden': 'true' }, CODE_PREFIX), input),
    h('p', { class: 'muted small code-hint' }, 'Or paste the link to their pass, for example from their email or WhatsApp.'),
    err,
    h('p', { class: 'muted small' }, sel ? `Checks in for ${sel.label}. Make sure the name that comes up is theirs.` : 'Choose your counter first.'),
    h(
      'div',
      { class: 'row' },
      h('button', { type: 'submit', class: 'btn btn-primary btn-lg', disabled: !sel }, 'Check in'),
      h('button', { type: 'button', class: 'btn btn-lg', onclick: close }, 'Cancel'),
    ),
  );
  const sheet = h(
    'div',
    { class: 'sheet', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'code-title' },
    h('div', { class: 'sheet-head' }, h('h2', { id: 'code-title' }, 'Enter registration code'), h('button', { type: 'button', class: 'btn btn-ghost', onclick: close }, 'Close')),
    form,
  );
  document.body.appendChild(sheet);
  input.focus();
}

// ---------- Boot ----------

async function init() {
  showPanel('loading', h('p', { class: 'pn-hint' }, 'Loading counters…'));
  try {
    // Show the header as soon as we know who this is, even if the checkpoints then fail to load,
    // so an admin always has a way back to the dashboard.
    const me = call<Me>('/api/me').then((m) => {
      if (m.eventName) $('#ev').textContent = m.eventName;
      isAdmin = m.role === 'admin';
      $('#dash').classList.toggle('hidden', !isAdmin);
    });
    me.catch(() => {});
    await Promise.all([me, loadCheckpoints()]);
    showPractice(practiceAt); // now that we know whether this is an organiser
    showStart();
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) return;
    showLoadError(e);
    return;
  }
  // Warm up the fallback decoder while the start screen is up.
  if (!(await hasNativeQr())) loadJsqr().catch(() => {});
}

$('#cp').addEventListener('click', () => changeCheckpoint());
// First-time tips, under the counter sign.
const tipRow = tips('scan', [
  { id: 'counter', text: 'Tap the coloured sign to choose your counter', target: '#cp' },
  { id: 'code', text: 'QR won’t scan? Type the registration code', target: '#code' },
], '/help#scanner');
if (tipRow) $('#cp').after(tipRow);
$('#code').addEventListener('click', openCode);
document.addEventListener('pointerdown', () => sound.unlock(), { passive: true });
addEventListener('offline', () => conn(null));

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    camera.stop();
    void wake(false);
    return;
  }
  renderHeader();
  counter();
  if (wantLive && !camera.live) void start();
  if (loadedAt && Date.now() - loadedAt > 60_000) loadCheckpoints().catch(() => {});
});

setInterval(() => {
  if (document.hidden) return;
  followWindows();
  renderHeader();
  if (loadedAt && Date.now() - loadedAt > CP_REFRESH) loadCheckpoints().catch(() => {});
}, 20_000);

counter();
void init();

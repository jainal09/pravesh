// Small helpers shared by the dashboard sections.

import { ApiError, KINDS, KIND_LABEL, KIND_LETTER, api, clockPref, fmtDay, fmtTime, fmtTimeSec, h, maskToKinds, toast, utcToIst, type Kind } from '../lib';
import type { CheckpointsResponse, Day, Me } from '../../shared/api';

export type View = (root: HTMLElement, ctx: ViewCtx) => void | (() => void);
export interface ViewCtx {
  id?: string; // "#/people/12" -> "12"
  params: URLSearchParams;
}

// ---------- App state ----------

export const app = {
  me: null as Me | null,
  setFlagged(_n: number) {},
  setEventName(_s: string) {},
  /** Re-reads who waits for "Send new emails" (the banner above every page). Call after adding or editing people. */
  refreshMail() {},
};

// ---------- Tables on phones ----------
// Tables marked .stack-sm show each row as a small card on narrow screens (admin.css). Each cell
// gets its column name as data-label, which the card shows in front of the value.

function labelCells(root: ParentNode) {
  for (const t of root.querySelectorAll<HTMLTableElement>('table.stack-sm')) {
    // A column whose name is only for screen readers (the actions column) gets no label on the card.
    const heads = [...t.querySelectorAll('thead th')].map((th) => (th.querySelector('.sr-only') ? '' : th.textContent?.trim() ?? ''));
    for (const tr of t.querySelectorAll('tbody tr, tfoot tr')) {
      [...tr.children].forEach((td, i) => {
        if (!td.hasAttribute('data-label')) td.setAttribute('data-label', heads[i] ?? '');
      });
    }
  }
}
const viewRoot = document.getElementById('main');
if (viewRoot) new MutationObserver(() => labelCells(viewRoot)).observe(viewRoot, { childList: true, subtree: true });

// ---------- Formatting ----------

export const nf = (n: number) => n.toLocaleString('en-IN');
export const pct = (a: number, b: number) => (b ? Math.round((a * 100) / b) : 0);
export const plural = (n: number, one: string, many = one + 's') => `${nf(n)} ${n === 1 ? one : many}`;

// Two kinds of time on the dashboard:
// - the event's clock (window hours, check-ins, the practice clock) is always India time, since that
//   is when the counters open; for a browser outside India it is labelled IST;
// - when something happened (emails, uploads, changes, the mailer sheet) shows in this browser's own
//   time zone, named when it is not India time. Organisers in India see IST everywhere.

/** Whether this browser's clock is on India time. */
export const LOCAL_IST = new Date().getTimezoneOffset() === -330;
/** Put after an event-clock time: "" in India, " IST" elsewhere. */
export const IST = LOCAL_IST ? '' : ' IST';

const localDay = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
// In this browser's own time zone, 12- or 24-hour as this device shows times.
const localTime = (ms: number, sec = false) =>
  new Intl.DateTimeFormat(clockPref() === '12' ? 'en-US' : 'en-GB', {
    hour: clockPref() === '12' ? 'numeric' : '2-digit', minute: '2-digit', ...(sec ? { second: '2-digit' } : {}), hour12: clockPref() === '12',
  }).format(ms);
const localZone = (ms: number) =>
  new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' }).formatToParts(ms).find((p) => p.type === 'timeZoneName')?.value ?? '';

/** "13:05" today, "Thu 10 Dec, 13:05" otherwise, on the event's clock (a check-in). */
export function when(ms: number, now = Date.now()): string {
  const d = utcToIst(ms);
  return (d.date === utcToIst(now).date ? fmtTime(ms) : `${fmtDay(d.date)}, ${fmtTime(ms)}`) + IST;
}

/** "Thu 10 Dec, 13:05": when something happened, in this browser's time ("…, 00:35 EST" outside India). */
export function stamp(ms: number): string {
  if (LOCAL_IST) return `${fmtDay(utcToIst(ms).date)}, ${fmtTime(ms)}`;
  return `${localDay.format(ms).replace(',', '')}, ${localTime(ms)} ${localZone(ms)}`;
}

/** "13:05:42" now, in this browser's time (zone named outside India). */
export const clock = (ms: number) => (LOCAL_IST ? fmtTimeSec(ms) : `${localTime(ms, true)} ${localZone(ms)}`);

export const dayName = (day: Pick<Day, 'label' | 'date'> | undefined, date: string) =>
  day ? `${day.label} · ${fmtDay(day.date)}` : fmtDay(date);

export const errMsg = (e: unknown) =>
  e instanceof ApiError ? e.message : e instanceof Error ? e.message : 'Something went wrong.';

// ---------- Elements ----------

export function pageHead(title: string, ...right: (Node | string | null | false)[]) {
  return h('div', { class: 'page-head' }, h('h1', null, title), h('div', { class: 'page-tools' }, ...right));
}

export const loading = (text = 'Loading…') => h('p', { class: 'muted loading' }, text);

export function failed(e: unknown, retry: () => void) {
  return h(
    'div',
    { class: 'notice notice-err', role: 'alert' },
    h('strong', null, "Couldn't load this. "),
    errMsg(e),
    ' ',
    h('button', { class: 'btn btn-sm', type: 'button', onclick: retry }, 'Try again'),
  );
}

/** An event's letter on a disc of its colour (needs a k-<kind> class on it or an ancestor). */
export const bullet = (k: Kind) => h('i', { class: `bul k-${k}`, 'aria-hidden': 'true' }, KIND_LETTER[k]);

/** Compact registration chips. */
export function kindChips(mask: number) {
  const kinds = maskToKinds(mask);
  if (!kinds.length) return h('span', { class: 'muted' }, 'None');
  return h('span', { class: 'chips' }, kinds.map((k) => h('span', { class: `chip chip-sm chip-k k-${k}` }, KIND_LABEL[k])));
}

export function kindOptions(selected?: string, all?: string) {
  return [
    all ? h('option', { value: '' }, all) : null,
    ...KINDS.map((k) => h('option', { value: k, selected: k === selected }, KIND_LABEL[k])),
  ];
}

export const kindLabel = (k: Kind) => KIND_LABEL[k];

/** Thin progress bar with an accessible value. */
export function bar(value: number, max: number, tone = '') {
  const p = Math.min(100, pct(value, max));
  return h(
    'span',
    { class: `bar ${tone}`, role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': max, 'aria-valuenow': value },
    h('i', { style: `width:${p}%` }),
  );
}

export const icon = {
  check: '✓',
  cross: '✕',
  warn: '!',
};

/** Status chip: icon + text, color only as a second signal. */
export function status(tone: 'ok' | 'err' | 'warn' | 'accent' | '', text: string, sym?: string) {
  return h('span', { class: `chip${tone ? ` chip-${tone}` : ''}` }, sym ? h('span', { 'aria-hidden': 'true' }, sym) : null, text);
}

// ---------- Actions ----------

/**
 * Run an async action with the button disabled. Errors go to `errEl` if given, otherwise a toast.
 * Resolves true on success.
 */
export async function run(btn: HTMLButtonElement | null | undefined, fn: () => Promise<unknown>, errEl?: HTMLElement | null): Promise<boolean> {
  if (btn) {
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
  }
  if (errEl) errEl.textContent = '';
  try {
    await fn();
    return true;
  } catch (e) {
    if (errEl) errEl.textContent = errMsg(e);
    else toast(errMsg(e), 'error', 5000);
    return false;
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.removeAttribute('aria-busy');
    }
  }
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = h('textarea', { style: 'position:fixed;top:0;left:0;opacity:0', readonly: true });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      /* ignore */
    }
    ta.remove();
    return ok;
  }
}

export async function copyWithToast(text: string, what = 'Copied') {
  toast((await copyText(text)) ? what : 'Copy failed. Select the text and copy it.', 'info', 2000);
}

/** Start a download of a same-origin URL. */
export function download(url: string) {
  const a = h('a', { href: url, download: '' });
  document.body.append(a);
  a.click();
  a.remove();
}

// ---------- Dialogs (native <dialog>) ----------

interface DialogOpts {
  title: string;
  body?: (Node | string)[];
  ok?: string; // omit for a dialog with only "Close"
  cancel?: string;
  danger?: boolean;
  wide?: boolean;
  /** Return false to keep the dialog open (e.g. failed validation). */
  onOk?: (btn: HTMLButtonElement) => Promise<boolean | void> | boolean | void;
}

export function openDialog(o: DialogOpts): Promise<boolean> {
  return new Promise((resolve) => {
    const err = h('p', { class: 'form-error', role: 'alert' });
    const okBtn = o.ok
      ? h('button', { class: `btn ${o.danger ? 'btn-danger btn-solid' : 'btn-primary'}`, type: 'submit' }, o.ok)
      : null;
    const cancelBtn = h('button', { class: 'btn', type: 'button', onclick: () => close(false) }, o.cancel ?? (o.ok ? 'Cancel' : 'Close'));
    const form = h(
      'form',
      { method: 'dialog' },
      h('h2', { class: 'dlg-title' }, o.title),
      h('div', { class: 'dlg-body' }, ...(o.body ?? [])),
      err,
      h('div', { class: 'dlg-actions' }, cancelBtn, okBtn),
    );
    const dlg = h('dialog', { class: `dlg${o.wide ? ' dlg-wide' : ''}` }, form);
    let done = false;
    const close = (v: boolean) => {
      if (done) return;
      done = true;
      dlg.close();
      dlg.remove();
      resolve(v);
    };
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (!okBtn) return close(false);
      let keep = false;
      const ok = await run(
        okBtn,
        async () => {
          keep = (await o.onOk?.(okBtn)) === false;
        },
        err,
      );
      if (ok && !keep) close(true);
    });
    dlg.addEventListener('cancel', (ev) => {
      ev.preventDefault();
      close(false);
    });
    document.body.append(dlg);
    dlg.showModal();
    (dlg.querySelector('input, textarea, select') as HTMLElement | null)?.focus();
  });
}

export const confirmDialog = (title: string, text: string, ok: string, danger = false) =>
  openDialog({ title, body: [h('p', null, text)], ok, danger });

/**
 * Ask for one line of text. `submit` runs inside the dialog so its errors show there.
 * Resolves the value, or null on cancel.
 */
export async function promptDialog(o: {
  title: string;
  text?: string;
  label: string;
  value?: string;
  ok: string;
  required?: boolean;
  danger?: boolean;
  submit?: (value: string) => Promise<unknown>;
}) {
  const input = h('input', { type: 'text', value: o.value ?? '', autocomplete: 'off' });
  let value: string | null = null;
  const ok = await openDialog({
    title: o.title,
    ok: o.ok,
    danger: o.danger,
    body: [o.text ? h('p', null, o.text) : '', h('div', { class: 'field' }, h('label', null, o.label, input))],
    onOk: async () => {
      value = input.value.trim();
      if (o.required && !value) throw new Error(`${o.label} is required.`);
      await o.submit?.(value);
    },
  });
  return ok ? value : null;
}

/** Copyable one-time secret (new passwords). */
export function secretBox(label: string, secret: string) {
  return h(
    'div',
    { class: 'secret' },
    h('div', { class: 'secret-label' }, label),
    h(
      'div',
      { class: 'secret-row' },
      h('code', { class: 'secret-value' }, secret),
      h('button', { class: 'btn btn-sm', type: 'button', onclick: () => copyWithToast(secret, 'Password copied') }, 'Copy'),
    ),
    h('div', { class: 'small muted' }, "Copy it now. It won't be shown again."),
  );
}

// ---------- Cached checkpoint list (day labels, eligibility per window) ----------

let cpCache: { at: number; data: CheckpointsResponse } | null = null;

export async function checkpoints(force = false): Promise<CheckpointsResponse> {
  if (!force && cpCache && Date.now() - cpCache.at < 30_000) return cpCache.data;
  const data = await api<CheckpointsResponse>('/api/checkpoints');
  cpCache = { at: Date.now(), data };
  return data;
}
export const dropCheckpointCache = () => (cpCache = null);

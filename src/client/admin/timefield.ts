// Time boxes for the Windows page: type a time or pick one from a list, shown as 24-hour (13:30) or
// 12-hour (1:30 PM) by a switch kept on this device. Underneath they always give and take 24-hour
// "HH:MM", which is what the server stores, so nothing else changes with the switch.

import { h } from '../lib';

export type Clock = '12' | '24';
const KEY = 'pv_clock';
const STEP_LIST = 15; // minutes between times in the list
const STEP_KEY = 5; // minutes per arrow key

/** The device's choice, or its own clock setting the first time. */
export function clockPref(): Clock {
  try {
    const v = localStorage.getItem(KEY);
    if (v === '12' || v === '24') return v;
  } catch {
    // private mode: fall through
  }
  const cycle = new Intl.DateTimeFormat(undefined, { hour: 'numeric' }).resolvedOptions().hourCycle;
  return cycle === 'h11' || cycle === 'h12' ? '12' : '24';
}

let clock: Clock = clockPref();
const fields = new Set<TimeField>();

/** "13:05" as this page shows it: "13:05", or "1:05 PM". */
export function showTime(t24: string, c: Clock = clock): string {
  if (c === '24') return t24;
  const [hh, mm] = t24.split(':').map(Number);
  return `${hh % 12 || 12}:${String(mm).padStart(2, '0')} ${hh < 12 ? 'AM' : 'PM'}`;
}

/**
 * A typed time as 24-hour "HH:MM", or null. Takes "9", "930", "0930", "9:30", "9.30", "21:30",
 * and with am/pm "9pm", "9:30 PM", "12 am" (midnight).
 */
export function parseTime(text: string): string | null {
  const m = text.trim().toLowerCase().replace(/\s+/g, '').match(/^(\d{1,2})(?:[:.]?(\d{2}))?(a|am|p|pm)?\.?$/);
  if (!m) return null;
  let hh = Number(m[1]);
  const mm = m[2] === undefined ? 0 : Number(m[2]);
  if (m[3]) {
    if (hh < 1 || hh > 12) return null;
    hh = (hh % 12) + (m[3].startsWith('p') ? 12 : 0);
  }
  if (hh > 23 || mm > 59) return null;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

const toMin = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
const fromMin = (n: number) => {
  const v = ((n % 1440) + 1440) % 1440;
  return `${String(Math.floor(v / 60)).padStart(2, '0')}:${String(v % 60).padStart(2, '0')}`;
};

/** Switch every time box on the page (and the device's choice) to 12- or 24-hour. */
export function setClock(c: Clock): void {
  clock = c;
  try {
    localStorage.setItem(KEY, c);
  } catch {
    // not kept: fine for this visit
  }
  for (const f of [...fields]) {
    if (!f.el.isConnected) fields.delete(f);
    else f.reformat();
  }
  closeList();
}

/** The "24 h | 12 h" switch for the page head. */
export function clockSwitch(onChange?: () => void): HTMLElement {
  const btn = (c: Clock, label: string) => {
    const b = h('button', { type: 'button', class: 'seg-btn', 'aria-pressed': String(clock === c) }, label);
    b.onclick = () => {
      setClock(c);
      for (const x of wrap.querySelectorAll('button')) x.setAttribute('aria-pressed', String(x === b));
      onChange?.();
    };
    return b;
  };
  const wrap = h('span', { class: 'seg', role: 'group', 'aria-label': 'Time format' }, btn('24', '24 h'), btn('12', '12 h'));
  return wrap;
}

// ---------- The list of times (one, shared, fixed to the screen so tables never clip it) ----------

let list: HTMLElement | null = null;
let owner: TimeField | null = null;

function closeList() {
  list?.remove();
  list = null;
  owner = null;
}

function openList(f: TimeField) {
  closeList();
  owner = f;
  const cur = f.value;
  const curMin = parseTime(cur) ? toMin(cur) : null;
  const el = h('div', { class: 'tf-list', role: 'listbox', 'aria-label': 'Times' });
  let near: HTMLElement | null = null;
  for (let n = 0; n < 1440; n += STEP_LIST) {
    const t = fromMin(n);
    const opt = h('div', { class: 'tf-opt', role: 'option', 'aria-selected': String(t === cur) }, showTime(t));
    // mousedown, not click: the box keeps the focus.
    opt.addEventListener('mousedown', (e) => {
      e.preventDefault();
      f.value = t;
      f.input.dispatchEvent(new Event('input', { bubbles: true }));
      closeList();
    });
    if (curMin !== null && n <= curMin) near = opt;
    el.append(opt);
  }
  const r = f.input.getBoundingClientRect();
  const below = innerHeight - r.bottom > 260 || r.top < 260;
  Object.assign(el.style, {
    left: `${Math.max(8, Math.min(r.left, innerWidth - 160))}px`,
    minWidth: `${Math.max(r.width, 120)}px`,
    ...(below ? { top: `${r.bottom + 4}px` } : { bottom: `${innerHeight - r.top + 4}px` }),
  });
  document.body.append(el);
  list = el;
  // The current time (or the one before it) at the top, so nearby times are one glance away.
  (near ?? el.firstElementChild as HTMLElement | null)?.scrollIntoView({ block: 'start' });
  el.scrollTop = Math.max(0, el.scrollTop - 4);
}

if (typeof window !== 'undefined') {
  addEventListener('scroll', (e) => {
    if (list && e.target !== list) closeList();
  }, true);
  addEventListener('resize', closeList);
}

// ---------- One box ----------

export class TimeField {
  readonly input: HTMLInputElement;
  readonly el: HTMLElement;

  constructor(value24: string, label: string) {
    this.input = h('input', {
      type: 'text', class: 'in-time', 'aria-label': label, autocomplete: 'off', spellcheck: false, maxlength: 9,
      'aria-haspopup': 'listbox', title: 'Type a time, or pick one. ↑ ↓ change it by 5 minutes.',
    });
    this.el = h('span', { class: 'tf' }, this.input);
    this.value = value24;
    fields.add(this);
    const box = this.input;
    // Digits, a colon or dot, a space and am/pm; nothing else can be typed.
    box.addEventListener('beforeinput', (e) => {
      const ev = e as InputEvent;
      if (ev.data && /[^\d:. apmAPM]/.test(ev.data)) ev.preventDefault();
    });
    box.addEventListener('focus', () => openList(this));
    box.addEventListener('click', () => {
      if (owner !== this) openList(this);
    });
    box.addEventListener('blur', () => {
      if (owner === this) closeList();
      // Tidy what was typed into the page's format ("930" becomes 09:30 or 9:30 AM).
      const t = parseTime(box.value);
      if (t && showTime(t) !== box.value) {
        box.value = showTime(t);
        box.dispatchEvent(new Event('input', { bubbles: true }));
      }
    });
    box.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && owner === this) {
        e.stopPropagation();
        closeList();
      } else if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !e.altKey) {
        e.preventDefault();
        const t = parseTime(box.value) ?? '09:00';
        const n = toMin(t) + (e.key === 'ArrowUp' ? STEP_KEY : -STEP_KEY);
        this.value = fromMin(Math.round(n / STEP_KEY) * STEP_KEY);
        box.dispatchEvent(new Event('input', { bubbles: true }));
        if (owner === this) openList(this);
      } else if (e.key === 'ArrowDown' && e.altKey) {
        e.preventDefault();
        openList(this);
      } else if (e.key === 'Enter' && owner === this) {
        closeList();
      }
    });
  }

  /** The time as 24-hour "HH:MM"; what was typed as it is, if it is not a time. */
  get value(): string {
    return parseTime(this.input.value) ?? this.input.value;
  }

  set value(t24: string) {
    const t = parseTime(t24);
    this.input.value = t ? showTime(t) : t24;
  }

  set placeholder(v: string) {
    this.input.placeholder = v;
  }

  /** Show the same time in the page's current format. */
  reformat(): void {
    const t = parseTime(this.input.value);
    if (t) this.input.value = showTime(t);
    this.input.placeholder = clock === '12' ? 'e.g. 9:30 AM' : 'HH:MM';
    this.el.classList.toggle('tf-12', clock === '12');
  }

  addEventListener(type: 'input' | 'keydown', fn: (e: Event) => void): void {
    this.input.addEventListener(type, fn);
  }
}

/** A time box; see TimeField. */
export function timeField(value24: string, label: string): TimeField {
  const f = new TimeField(value24, label);
  f.reformat();
  return f;
}

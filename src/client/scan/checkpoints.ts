// Checkpoint choice for the scanner: default selection, window status text and the picker sheet.

import type { Checkpoint, Day } from '../../shared/api';
import { fmtDay, fmtTime, h, todayIst, utcToIst, windowOrder } from '../lib';

export type WindowState = { open: boolean; text: string };

export const dayOf = (c: Checkpoint, days: Day[]) => days.find((d) => d.id === c.dayId)?.date ?? utcToIst(c.start).date;

export const windowText = (c: Checkpoint) => `${fmtTime(c.start)}–${fmtTime(c.end)}`;

/** Short state for the header and picker. The day and times are shown next to it. */
export function windowState(c: Checkpoint, now: number): WindowState {
  if (c.start <= now && now < c.end) return { open: true, text: 'Open now' };
  return { open: false, text: now < c.start ? 'Not open yet' : 'Closed' };
}

const CHECK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12.5l5 5L20 6.5"/></svg>';
const DOT = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="6"/></svg>';

function icon(svg: string, cls: string) {
  const s = h('span', { class: cls });
  s.innerHTML = svg;
  return s;
}

export interface PickerOpts {
  days: Day[];
  list: Checkpoint[];
  selectedId?: number;
  now: number;
  /** Several windows run at once: ask which counter this phone is at, listing just these first. */
  ask?: Checkpoint[];
  onPick: (c: Checkpoint) => void;
  onClose: () => void;
}

/** Full-screen list grouped by day. Returns a function that closes it. */
export function openPicker(o: PickerOpts): () => void {
  const close = () => {
    sheet.remove();
    removeEventListener('keydown', onKey);
    o.onClose();
  };
  const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close();

  const days = [...o.days];
  // Checkpoints whose day is missing still get listed under their own date.
  for (const c of o.list) {
    if (!days.some((d) => d.id === c.dayId)) days.push({ id: c.dayId, date: utcToIst(c.start).date, label: '' });
  }
  days.sort((a, b) => a.date.localeCompare(b.date));
  const today = todayIst(o.now);
  let focusEl: HTMLElement | null = null;

  const item = (c: Checkpoint, asking: boolean) => {
        const st = windowState(c, o.now);
        const sel = !asking && c.id === o.selectedId;
        const btn = h(
          'button',
          {
            type: 'button',
            class: `pk-item k-${c.kind}${sel ? ' is-sel' : ''}`,
            'aria-pressed': sel ? 'true' : 'false',
            onclick: () => {
              close();
              o.onPick(c);
            },
          },
          h('span', { class: 'pk-main' }, h('span', { class: 'pk-label' }, c.label), h('span', { class: 'pk-time num' }, windowText(c))),
          st.open ? h('span', { class: 'chip chip-ok' }, icon(DOT, 'ico'), 'Open now') : c.end <= o.now ? h('span', { class: 'pk-ended' }, 'Ended') : null,
          sel ? h('span', { class: 'pk-sel' }, icon(CHECK, 'ico'), 'Selected') : null,
        );
        if (!asking && (sel || (!focusEl && st.open))) focusEl = btn;
        return btn;
  };

  const groups = days.map((d) => {
    const items = o.list.filter((c) => c.dayId === d.id).sort(windowOrder);
    if (!items.length) return null;
    return h(
      'section',
      { class: 'pk-day' },
      h('h3', null, fmtDay(d.date), d.label ? h('span', null, ` · ${d.label}`) : null, d.date === today ? h('span', { class: 'pk-today' }, 'Today') : null),
      items.map((c) => item(c, false)),
    );
  });

  // The question: just the windows running together, in the organisers' order, none picked for them.
  const asking = o.ask && o.ask.length > 1 ? o.ask : null;
  let body: Parameters<typeof h>[2] = groups.some(Boolean) ? groups : h('p', { class: 'muted pk-empty' }, 'No counters yet. The organisers add the event days and times on the dashboard.');
  if (asking) {
    const names = asking.map((c) => c.label);
    const both = names.length === 2 ? `${names[0]} and ${names[1]}` : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
    const when = asking[0].start <= o.now ? 'are open at the same time' : `open together at ${fmtTime(asking[0].start)}`;
    const others = h('div', { class: 'pk-others' });
    const more = h('button', { type: 'button', class: 'btn btn-ghost pk-more' }, 'Show all windows');
    more.onclick = () => {
      more.remove();
      others.append(...groups.filter((g): g is HTMLElement => !!g));
    };
    body = [
      h('p', { class: 'pk-ask' }, `${both} ${when}. Tap the one at your table: every pass you scan is checked in there.`),
      h('section', { class: 'pk-day pk-asking' }, asking.map((c) => item(c, true))),
      more,
      others,
    ];
  }

  const sheet = h(
    'div',
    { class: 'sheet', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'pk-title' },
    h(
      'div',
      { class: 'sheet-head' },
      h('h2', { id: 'pk-title', tabindex: '-1' }, asking ? 'Which counter are you at?' : 'Choose your counter'),
      h('button', { type: 'button', class: 'btn btn-ghost', onclick: close }, 'Close'),
    ),
    h('div', { class: 'sheet-body' }, body),
  );
  document.body.appendChild(sheet);
  addEventListener('keydown', onKey);
  // Asking: no window gets the focus, so none looks picked already.
  const target = asking ? sheet.querySelector<HTMLElement>('#pk-title') : (focusEl as HTMLElement | null);
  if (target) {
    target.scrollIntoView({ block: 'center' });
    target.focus({ preventScroll: true });
  }
  return close;
}

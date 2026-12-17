// Windows: event days and their check-in windows (checkpoints), edited inline.

import { KINDS, KIND_LABEL, admits, api, clockSwitch, fmtDay, fmtTime24, h, isMeal, mount, toast, todayIst, windowOrder, type Kind, tips } from '../lib';
import type { Checkpoint, CheckpointInput, CheckpointsResponse, Day, DeletedWindows, RegistrantFacets, Stats, WindowStat } from '../../shared/api';
import { parseTime, showTime, timeField, type TimeField } from './timefield';
import {
  app,
  checkpoints,
  confirmDialog,
  dropCheckpointCache,
  errMsg,
  failed,
  kindOptions,
  loading,
  nf,
  openDialog,
  pageHead,
  promptDialog,
  run,
  stamp,
  type View,
} from './ui';

// Suggested times for a new window of each kind (IST). The admin edits them anyway.
const DEFAULT_TIMES: Record<Kind, [string, string]> = {
  quiz: ['09:00', '18:00'],
  conference: ['09:00', '18:00'],
  breakfast: ['08:00', '10:00'],
  morning_tea: ['11:00', '11:30'],
  lunch: ['12:30', '14:30'],
  high_tea: ['16:00', '17:30'],
};

/**
 * Who a window lets in: '' = people registered for its own event, 'all' = anyone with a pass,
 * another event's registrants, or (registered, and) one value of a sheet column: "cat:<column>\u0001<value>".
 */
type Who = string;
const SEP = '\u0001';
const WHO_HELP = 'Who can check in at this window.';
const catWho = (col: string, val: string) => `cat:${col}${SEP}${val}`;
const whoOf = (c: Pick<Checkpoint, 'everyone' | 'forKind' | 'forCol' | 'forVal'>): Who =>
  c.everyone ? 'all' : c.forCol && c.forVal ? catWho(c.forCol, c.forVal) : c.forKind ?? '';
function whoBody(w: Who) {
  if (w.startsWith('cat:')) {
    const [forCol, forVal] = w.slice(4).split(SEP);
    return { everyone: false, forKind: null, forCol, forVal };
  }
  return { everyone: w === 'all', forKind: w && w !== 'all' ? (w as Kind) : null, forCol: null, forVal: null };
}
const regFor = (k: Kind) => `Registered for ${isMeal(k) ? '' : 'the '}${KIND_LABEL[k].toLowerCase()}`;

/** The sheet's category columns (Quiz Category, Batch …), for windows meant for one group. */
let categories: RegistrantFacets['categories'] = [];

/** The choices for a window of `kind`: its own registrants, everyone, those of the quiz or the conference, or one sheet group. */
function whoOptions(sel: HTMLSelectElement, kind: Kind, who: Who) {
  const others = KINDS.filter((k) => k !== kind && !isMeal(k));
  mount(
    sel,
    h('option', { value: '', selected: who === '' }, regFor(kind)),
    others.map((k) => h('option', { value: k, selected: who === k }, regFor(k))),
    categories.map((c) =>
      h(
        'optgroup',
        { label: `${regFor(kind)}, and ${c.column}` },
        c.values.map((v) => h('option', { value: catWho(c.column, v.value), selected: who === catWho(c.column, v.value) }, `${c.column}: ${v.value}`)),
      ),
    ),
    h('option', { value: 'all', selected: who === 'all' }, 'Everyone with a pass'),
  );
  // A saved group the sheet no longer has still shows.
  if (who && !sel.value) sel.append(h('option', { value: who, selected: true }, who.startsWith('cat:') ? who.slice(4).replace(SEP, ': ') : who));
}

export const windows: View = (root) => {
  const body = h('div', { class: 'stack' }, loading());
  const deletedBox = h('div');
  const dayDate = h('input', { type: 'date', required: true, 'aria-label': 'Date' });
  const dayLabel = h('input', { type: 'text', placeholder: 'Day 1', 'aria-label': 'Label', autocomplete: 'off' });
  const addBtn = h('button', { class: 'btn btn-primary', type: 'submit' }, 'Add day');
  const addErr = h('p', { class: 'form-error', role: 'alert' });
  const addForm = h(
    'form',
    {
      class: 'panel panel-body inline-form',
      onsubmit: (ev: Event) => {
        ev.preventDefault();
        const label = dayLabel.value.trim() || dayLabel.placeholder;
        if (!dayDate.value) {
          addErr.textContent = 'Pick a date.';
          return;
        }
        void run(
          addBtn,
          async () => {
            await api<Day>('/api/admin/days', { body: { date: dayDate.value, label } });
            toast(`${label} added`, 'ok');
            dayLabel.value = '';
            await reload();
          },
          addErr,
        );
      },
    },
    h('h2', { class: 'form-title' }, 'Add a day'),
    h('div', { class: 'field' }, h('label', null, 'Date', dayDate)),
    h('div', { class: 'field' }, h('label', null, 'Label', dayLabel)),
    h('div', { class: 'field field-btn' }, addBtn),
    addErr,
  );

  mount(
    root,
    pageHead('Windows', clockSwitch()),
    tips('windows', [
      { id: 'who', text: '“Who can check in” decides who each window lets in', target: '.in-who' },
      { id: 'tag', text: 'A tag line shows on the pass after a scan', target: '.in-tag' },
    ], '/help#windows'),
    h('p', { class: 'lede' }, 'Event days and their check-in windows. Times are IST. ', h('strong', null, 'Changes take effect on the next scan.')),
    body,
    addForm,
    deletedBox,
  );

  async function reload() {
    dropCheckpointCache();
    const [cp, stats, facets] = await Promise.all([
      checkpoints(true),
      api<Stats>('/api/admin/stats').catch(() => null),
      api<RegistrantFacets>('/api/admin/registrants/facets').catch(() => null),
    ]);
    categories = facets?.categories ?? [];
    render(cp, stats);
  }

  function render(cp: CheckpointsResponse, stats: Stats | null) {
    const days = [...cp.days].sort((a, b) => a.date.localeCompare(b.date));
    // Suggest the next day's date and label.
    const last = days[days.length - 1];
    dayDate.value = last ? nextDate(last.date) : todayIst(cp.now);
    dayLabel.placeholder = `Day ${days.length + 1}`;
    const stat = new Map((stats?.windows ?? []).map((w) => [w.id, w]));
    if (!days.length) {
      mount(body, h('div', { class: 'panel panel-body muted' }, 'No event days yet. Add the first day below, then add its windows.'));
      return;
    }
    mount(
      body,
      days.map((d) =>
        dayPanel(
          d,
          cp.checkpoints.filter((c) => c.dayId === d.id).sort(windowOrder),
          stat,
          (stats?.total ?? 0) > 0,
          cp.now,
          reload,
        ),
      ),
    );
    if (app.me?.super) void showDeleted();
  }

  /** Deleted days and windows, to restore (super admins). Shown only when there are some. */
  async function showDeleted() {
    let d: DeletedWindows;
    try {
      d = await api<DeletedWindows>('/api/admin/deleted');
    } catch {
      return;
    }
    if (!d.days.length && !d.windows.length) return mount(deletedBox);
    const checks = (n: number) => (n ? `${n} check-in${n === 1 ? '' : 's'} kept` : 'no check-ins');
    const restore = (path: string, what: string) => {
      const b = h('button', { class: 'btn btn-sm', type: 'button' }, 'Restore');
      b.onclick = () =>
        void run(b, async () => {
          await api(path, { body: {} });
          toast(`${what} restored`, 'ok');
          await reload();
        });
      return b;
    };
    mount(
      deletedBox,
      h(
        'section',
        { class: 'panel' },
        h('div', { class: 'panel-head' }, h('h2', null, 'Deleted'), h('span', { class: 'muted small' }, 'Hidden from the scanner, the desk and every count. Nothing was erased.')),
        h(
          'ul',
          { class: 'plain-list deleted-list' },
          d.days.map((x) =>
            h('li', null, h('span', null, h('strong', null, x.label), ` · ${fmtDay(x.date)} · ${x.windows} window${x.windows === 1 ? '' : 's'} · ${checks(x.checkins)} · deleted ${stamp(x.deletedAt)}`), restore(`/api/admin/days/${x.id}/restore`, x.label)),
          ),
          d.windows.map((x) =>
            h('li', null, h('span', null, h('strong', null, x.label), ` on ${x.day} · ${checks(x.checkins)} · deleted ${stamp(x.deletedAt)}`), restore(`/api/admin/checkpoints/${x.id}/restore`, x.label)),
          ),
        ),
      ),
    );
  }

  const first = () => reload().catch((e) => mount(body, failed(e, () => (mount(body, loading()), void first()))));
  void first();
  return undefined;
};

function nextDate(date: string) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

function dayPanel(day: Day, cps: Checkpoint[], stat: Map<number, WindowStat>, haveRegs: boolean, now: number, reload: () => Promise<void>) {
  const rename = h('button', { class: 'btn btn-sm', type: 'button' }, 'Rename');
  const tmpl = h('button', { class: 'btn btn-sm', type: 'button' }, 'Add windows…');
  // Deleting (it can be undone) is for super admins.
  const del = app.me?.super ? h('button', { class: 'btn btn-sm btn-ghost btn-danger', type: 'button' }, 'Delete day') : null;

  rename.onclick = async () => {
    const label = await promptDialog({
      title: 'Rename day',
      label: 'Label',
      value: day.label,
      ok: 'Save',
      required: true,
      submit: (v) => api(`/api/admin/days/${day.id}`, { method: 'PUT', body: { label: v } }),
    });
    if (label !== null) await run(null, reload);
  };
  tmpl.onclick = async () => {
    // Not every day has every meal or session: pick which windows this day gets.
    const have = new Set(cps.map((c) => c.kind));
    const order: Kind[] = ['breakfast', 'conference', 'quiz', 'morning_tea', 'lunch', 'high_tea'];
    const boxes = order.map((k) => {
      const box = h('input', { type: 'checkbox', value: k, checked: !have.has(k), disabled: have.has(k) });
      const [s, e] = DEFAULT_TIMES[k];
      return {
        box,
        row: h('label', { class: 'pick-row' }, box, ` ${KIND_LABEL[k]} `, h('span', { class: 'muted' }, have.has(k) ? '· already on this day' : `· ${showTime(s)}–${showTime(e)}`)),
      };
    });
    let added = 0;
    const ok = await openDialog({
      title: `Add windows to ${day.label}`,
      body: [h('p', { class: 'muted' }, 'Untick anything this day does not have. You can change the times afterwards.'), ...boxes.map((b) => b.row)],
      ok: 'Add windows',
      onOk: async () => {
        const kinds = boxes.filter((b) => b.box.checked && !b.box.disabled).map((b) => b.box.value);
        if (!kinds.length) throw new Error('Tick at least one window.');
        const r = await api<{ checkpoints: Checkpoint[] }>(`/api/admin/days/${day.id}/template`, { body: { kinds } });
        added = r.checkpoints.length;
      },
    });
    if (!ok) return;
    toast(`Added ${added} window${added === 1 ? '' : 's'} to ${day.label}`, 'ok');
    await reload();
  };
  if (del) {
    del.onclick = async () => {
      const ok = await openDelete(day, cps.length);
      if (ok) await run(null, reload);
    };
  }

  const zero = haveRegs ? cps.filter((c) => stat.get(c.id)?.eligible === 0 && !c.everyone) : [];
  // Each window allows one check-in per person, so two windows for one meal open at the same time
  // (two counters) mean two meals. Separate breaks, like morning and afternoon tea, are fine.
  const overlapping = (k: Kind) => {
    const list = cps.filter((c) => c.kind === k);
    return list.filter((a) => list.some((b) => b !== a && a.start < b.end && b.start < a.end));
  };
  const twice = KINDS.filter(isMeal).filter((k) => overlapping(k).length > 1);
  const isToday = day.date === todayIst(now);

  return h(
    'section',
    { class: 'panel day-panel' },
    h(
      'div',
      { class: 'panel-head' },
      h('h2', null, day.label, h('span', { class: 'muted' }, ` · ${fmtDay(day.date)}`)),
      isToday ? h('span', { class: 'chip chip-accent' }, 'Today') : null,
      h('span', { class: 'spacer' }),
      rename,
      tmpl,
      del,
    ),
    twice.length
      ? h(
          'div',
          { class: 'notice notice-warn day-notice' },
          twice.map((k) =>
            h(
              'div',
              null,
              h('strong', null, `! ${day.label} has ${overlapping(k).length} ${KIND_LABEL[k].toLowerCase()} windows open at the same time.`),
              ' Each window lets a person in once, so someone could eat at each of them. For several counters, keep one window and open the scanner on several phones.',
            ),
          ),
        )
      : null,
    zero.length
      ? h(
          'div',
          { class: 'notice notice-warn day-notice' },
          zero.map((c) => h('div', null, h('strong', null, `Nobody is registered for ${c.label} · ${day.label}.`), ` Check the ${KIND_LABEL[admits(c)].toLowerCase()} column mapping on `, h('a', { href: '#/import' }, 'Import'), '.')),
        )
      : null,
    h(
      'div',
      { class: 'table-wrap' },
      h(
        'table',
        { class: 'wedit stack-sm' },
        h('colgroup', null, ['c-drag', 'c-kind', 'c-label', 'c-time', 'c-time', 'c-every', 'c-elig', 'c-act'].map((c) => h('col', { class: c }))),
        h(
          'thead',
          null,
          h(
            'tr',
            null,
            h('th', null, h('span', { class: 'sr-only' }, 'Order')),
            h('th', null, 'Kind'),
            h('th', null, 'Label'),
            h('th', null, 'Start'),
            h('th', null, 'End'),
            h('th', { title: WHO_HELP }, 'Who can check in'),
            h('th', { class: 'num' }, 'Eligible'),
            h('th', null, h('span', { class: 'sr-only' }, 'Actions')),
          ),
        ),
        sortable(
          h('tbody', null, cps.length ? cps.map((c) => editRow(c, day, stat.get(c.id), reload)) : h('tr', null, h('td', { colspan: 8, class: 'muted' }, 'No windows yet. Use “Add windows…” or add one below.'))),
          day,
          reload,
        ),
        h('tfoot', null, addRow(day, cps, reload)),
      ),
    ),
    h(
      'p',
      { class: 'small muted table-note' },
      h('strong', null, 'Who can check in: '),
      'usually the people registered for that event in the sheet. Pick “Registered for the quiz” for a meal only quiz participants get, such as meals on the quiz day. A sheet group, such as “Quiz Category: Junior Quiz”, lets in only that group of the people registered for the window’s event. “Everyone with a pass” ignores the sheet.',
    ),
  );
}

/** Confirm and delete inside the dialog, so a refusal (409: it has check-ins) shows right there. */
function openDelete(day: Day, count: number) {
  return openDialog({
    title: `Delete ${day.label}?`,
    body: [
      h('p', null, count ? `Its ${count} window${count === 1 ? '' : 's'} go with it.` : 'This day has no windows.'),
      h('p', { class: 'muted' }, 'Nothing is erased: the day is hidden from the scanner, the desk and every count, and its check-ins are kept. Restore it any time under Deleted, at the bottom of this page.'),
    ],
    ok: 'Delete day',
    danger: true,
    onOk: async () => {
      await api(`/api/admin/days/${day.id}`, { method: 'DELETE' });
      toast(`${day.label} deleted`, 'ok');
    },
  });
}

interface RowInputs {
  label: HTMLInputElement;
  tag: HTMLTextAreaElement;
  start: TimeField;
  end: TimeField;
  who: HTMLSelectElement;
}

/** Grow a tag line box to show all of its text. */
function fitTag(el: HTMLTextAreaElement) {
  if (!el.isConnected) return;
  el.style.height = 'auto';
  el.style.height = `${el.scrollHeight + 2}px`;
}

/** The tag line: a box that grows with its text, so the whole line can be read and edited. */
function tagBox(tagline: string): HTMLTextAreaElement {
  const el = h('textarea', {
    rows: 1, 'aria-label': 'Tag line', class: 'in-tag', maxlength: 300, spellcheck: 'true',
    placeholder: 'Tag line on the pass (optional)',
  });
  el.value = tagline;
  el.addEventListener('input', () => fitTag(el));
  // Sized once it is on the page.
  requestAnimationFrame(() => fitTag(el));
  return el;
}
// The column width follows the window, and with it the number of lines.
addEventListener('resize', () => document.querySelectorAll<HTMLTextAreaElement>('textarea.in-tag').forEach(fitTag));

function inputs(label: string, start: string, end: string, kind: Kind, who: Who, tagline = ''): RowInputs {
  const sel = h('select', { 'aria-label': 'Who can check in', class: 'in-who' });
  whoOptions(sel, kind, who);
  return {
    label: h('input', { type: 'text', value: label, 'aria-label': 'Label', autocomplete: 'off', class: 'in-label' }),
    tag: tagBox(tagline),
    start: timeField(start, 'Start time'),
    end: timeField(end, 'End time'),
    who: sel,
  };
}

function validate(i: RowInputs): string | null {
  if (!i.label.value.trim()) return 'Give the window a label.';
  const s = parseTime(i.start.value);
  const e = parseTime(i.end.value);
  if (!s || !e) return 'Give a start and an end time, for example 12:30 or 12:30 PM.';
  i.start.value = s;
  i.end.value = e;
  if (e <= s) return 'End must be after start.';
  return null;
}

function editRow(c: Checkpoint, day: Day, st: WindowStat | undefined, reload: () => Promise<void>) {
  let cur = { label: c.label, start: fmtTime24(c.start), end: fmtTime24(c.end), who: whoOf(c), tag: c.tagline ?? '' };
  const i = inputs(cur.label, cur.start, cur.end, c.kind, cur.who, cur.tag);
  const save = h('button', { class: 'btn btn-sm btn-primary hidden', type: 'button' }, 'Save');
  const cancel = h('button', { class: 'btn btn-sm btn-ghost hidden', type: 'button' }, 'Cancel');
  const del = app.me?.super ? h('button', { class: 'btn btn-sm btn-ghost btn-danger', type: 'button', 'aria-label': `Delete ${c.label}` }, 'Delete') : null;
  const err = h('div', { class: 'form-error small', role: 'alert' });

  const dirty = () => i.label.value !== cur.label || i.start.value !== cur.start || i.end.value !== cur.end || i.who.value !== cur.who || i.tag.value !== cur.tag;
  const refresh = () => {
    const d = dirty();
    save.classList.toggle('hidden', !d);
    cancel.classList.toggle('hidden', !d);
    tr.classList.toggle('is-dirty', d);
  };

  const doSave = () => {
    const bad = validate(i);
    if (bad) {
      err.textContent = bad;
      return;
    }
    const body: CheckpointInput = {
      dayId: day.id, kind: c.kind, label: i.label.value.trim(), startTime: i.start.value, endTime: i.end.value, ...whoBody(i.who.value as Who),
      tagline: i.tag.value,
    };
    void run(
      save,
      async () => {
        const r = await api<Checkpoint>(`/api/admin/checkpoints/${c.id}`, { method: 'PUT', body });
        cur = { label: r.label, start: fmtTime24(r.start), end: fmtTime24(r.end), who: whoOf(r), tag: r.tagline ?? '' };
        i.label.value = cur.label;
        i.tag.value = cur.tag;
        i.start.value = cur.start;
        i.end.value = cur.end;
        i.who.value = cur.who;
        // The eligible count depends on who the window lets in.
        if (r.everyone !== c.everyone || r.forKind !== c.forKind || r.forCol !== c.forCol || r.forVal !== c.forVal) void reload();
        dropCheckpointCache();
        toast('Saved. Applies to the next scan.', 'ok');
      },
      err,
    ).then(refresh);
  };
  save.onclick = doSave;
  cancel.onclick = () => {
    i.label.value = cur.label;
    i.start.value = cur.start;
    i.end.value = cur.end;
    i.who.value = cur.who;
    i.tag.value = cur.tag;
    fitTag(i.tag);
    err.textContent = '';
    refresh();
  };
  if (del) {
    del.onclick = async () => {
      const ok = await openDialogDelete(c, day);
      if (ok) await run(null, reload);
    };
  }
  for (const el of [i.label, i.tag, i.start.input, i.end.input]) {
    el.addEventListener('input', refresh);
    el.addEventListener('keydown', (e) => {
      const ev = e as KeyboardEvent;
      if (ev.key !== 'Enter' || ev.shiftKey) return;
      // A tag line is one paragraph: Enter saves instead of starting a new line.
      if (el === i.tag) ev.preventDefault();
      if (dirty()) doSave();
    });
  }
  i.who.addEventListener('change', refresh);

  const grip = h('button', {
    class: 'grip',
    type: 'button',
    title: 'Drag to change the order',
    'aria-label': `Move ${c.label}. Drag, or use the up and down arrow keys.`,
  });
  grip.innerHTML = GRIP;
  const tr: HTMLTableRowElement = h(
    'tr',
    { 'data-id': c.id },
    h(
      'td',
      { class: 'grip-cell' },
      grip,
      h('button', { class: 'step-up', type: 'button', 'aria-label': `Move ${c.label} up` }, '↑'),
      h('button', { class: 'step-down', type: 'button', 'aria-label': `Move ${c.label} down` }, '↓'),
    ),
    h('td', { class: 'nowrap' }, h('span', { class: `chip chip-k k-${c.kind}` }, KIND_LABEL[c.kind])),
    h('td', null, i.label, i.tag, err),
    h('td', null, i.start.el),
    h('td', null, i.end.el),
    h('td', null, i.who),
    h('td', { class: st && st.eligible === 0 && !c.everyone ? 'num warn-text' : 'num muted' }, st ? (st.eligible === 0 && !c.everyone ? '! 0' : nf(st.eligible)) : '–'),
    h('td', { class: 'row-actions' }, save, cancel, del),
  );
  return tr;
}

const GRIP =
  '<svg viewBox="0 0 12 18" width="12" height="18" aria-hidden="true"><g fill="currentColor"><circle cx="3" cy="3" r="1.6"/><circle cx="9" cy="3" r="1.6"/><circle cx="3" cy="9" r="1.6"/><circle cx="9" cy="9" r="1.6"/><circle cx="3" cy="15" r="1.6"/><circle cx="9" cy="15" r="1.6"/></g></svg>';

/**
 * Drag a day's rows by their grip (mouse or touch), or move them with the arrow keys on the grip.
 * The new order is saved for everyone, and used by the scanner, the desk and the Overview too.
 */
function sortable(tbody: HTMLElement, day: Day, reload: () => Promise<void>): HTMLElement {
  const rows = () => [...tbody.querySelectorAll<HTMLTableRowElement>('tr[data-id]')];
  const order = () => rows().map((r) => Number(r.dataset.id));
  let saved = order().join();
  let timer = 0;
  const save = () => {
    clearTimeout(timer);
    const ids = order();
    if (ids.join() === saved) return;
    // A short pause, so several arrow presses save once.
    timer = window.setTimeout(async () => {
      try {
        await api(`/api/admin/days/${day.id}/order`, { method: 'PUT', body: { ids } });
        saved = ids.join();
        dropCheckpointCache();
        toast('Order saved', 'ok');
      } catch (e) {
        toast(errMsg(e), 'error');
        await reload();
      }
    }, 400);
  };

  // The finger or mouse is followed on the whole page while dragging: moving the row in the table
  // drops any pointer capture, and touch events would then stop reaching the table.
  let dragging: HTMLTableRowElement | null = null;
  let lastY = 0;
  let frame = 0;
  /** Put the dragged row where the pointer is: before or after the row under it, or first or last. */
  const place = (y: number) => {
    if (!dragging) return;
    const list = rows();
    const over = list.find((r) => {
      const b = r.getBoundingClientRect();
      return r !== dragging && y >= b.top && y <= b.bottom;
    });
    if (over) {
      const b = over.getBoundingClientRect();
      if (y < b.top + b.height / 2) over.before(dragging);
      else over.after(dragging);
    } else if (y < list[0].getBoundingClientRect().top && list[0] !== dragging) list[0].before(dragging);
    else if (y > list[list.length - 1].getBoundingClientRect().bottom && list[list.length - 1] !== dragging) list[list.length - 1].after(dragging);
  };
  // Held near the top or bottom of the screen, the page keeps scrolling (faster nearer the edge).
  const edge = () => {
    if (!dragging) return;
    const zone = 90;
    const d = lastY < zone ? -(zone - lastY) : lastY > innerHeight - zone ? lastY - (innerHeight - zone) : 0;
    if (d) {
      scrollBy(0, Math.max(-22, Math.min(22, d / 3)));
      place(lastY);
    }
    frame = requestAnimationFrame(edge);
  };
  const move = (e: PointerEvent) => {
    if (!dragging) return;
    e.preventDefault();
    lastY = e.clientY;
    place(lastY);
  };
  const drop = () => {
    removeEventListener('pointermove', move);
    removeEventListener('pointerup', drop);
    removeEventListener('pointercancel', drop);
    cancelAnimationFrame(frame);
    if (!dragging) return;
    dragging.classList.remove('dragging');
    dragging = null;
    save();
  };
  tbody.addEventListener('pointerdown', (e) => {
    const grip = (e.target as Element).closest<HTMLElement>('.grip');
    if (!grip || e.button > 0) return;
    dragging = grip.closest('tr');
    dragging?.classList.add('dragging');
    lastY = e.clientY;
    e.preventDefault();
    addEventListener('pointermove', move, { passive: false });
    addEventListener('pointerup', drop);
    addEventListener('pointercancel', drop);
    frame = requestAnimationFrame(edge);
  });
  // One step up or down: the arrow keys on the grip, or the ↑ ↓ buttons shown on phones.
  const step = (tr: HTMLTableRowElement, up: boolean) => {
    const list = rows();
    const to = list[list.indexOf(tr) + (up ? -1 : 1)];
    if (!to) return false;
    if (up) to.before(tr);
    else to.after(tr);
    tr.scrollIntoView({ block: 'nearest' });
    save();
    return true;
  };
  tbody.addEventListener('click', (e) => {
    const b = (e.target as Element).closest<HTMLElement>('.step-up, .step-down');
    if (!b) return;
    step(b.closest('tr')!, b.classList.contains('step-up'));
    b.focus();
  });
  tbody.addEventListener('keydown', (e) => {
    const grip = (e.target as Element).closest<HTMLElement>('.grip');
    if (!grip || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
    e.preventDefault();
    step(grip.closest('tr')!, e.key === 'ArrowUp');
    grip.focus();
  });
  return tbody;
}

function openDialogDelete(c: Checkpoint, day: Day) {
  return openDialog({
    title: `Delete ${c.label} on ${day.label}?`,
    body: [h('p', { class: 'muted' }, 'Nothing is erased: the window is hidden from the scanner, the desk and every count, and its check-ins are kept. Restore it any time under Deleted, at the bottom of this page.')],
    ok: 'Delete window',
    danger: true,
    onOk: async () => {
      await api(`/api/admin/checkpoints/${c.id}`, { method: 'DELETE' });
      toast(`${c.label} deleted`, 'ok');
    },
  });
}

/**
 * What a new window on this day most likely is: the first meal the day does not have yet, letting in
 * whoever its other meals let in (quiz-day meals are for quiz people); else the day's own event.
 */
function suggest(cps: Checkpoint[]): { kind: Kind; who: Who } {
  const have = new Set(cps.map((c) => c.kind));
  const meal = KINDS.filter(isMeal).find((k) => !have.has(k));
  const other = cps.find((c) => isMeal(c.kind) && !c.forCol);
  if (meal) return { kind: meal, who: other ? whoOf(other) : '' };
  return { kind: cps.find((c) => !isMeal(c.kind))?.kind ?? 'breakfast', who: '' };
}

function addRow(day: Day, cps: Checkpoint[], reload: () => Promise<void>) {
  const { kind: first, who: firstWho } = suggest(cps);
  const kind = h('select', { 'aria-label': 'Kind' }, kindOptions(first));
  const i = inputs(KIND_LABEL[first], ...DEFAULT_TIMES[first], first, firstWho);
  i.label.placeholder = 'Label';
  let labelTouched = false;
  i.label.addEventListener('input', () => (labelTouched = true));
  kind.addEventListener('change', () => {
    const k = kind.value as Kind;
    if (!labelTouched) i.label.value = KIND_LABEL[k];
    [i.start.value, i.end.value] = DEFAULT_TIMES[k];
    const who = i.who.value;
    whoOptions(i.who, k, who === k ? '' : who);
  });
  const add = h('button', { class: 'btn btn-sm', type: 'button' }, 'Add window');
  const err = h('div', { class: 'form-error small', role: 'alert' });
  add.onclick = () => {
    const bad = validate(i);
    if (bad) {
      err.textContent = bad;
      return;
    }
    const body: CheckpointInput = {
      dayId: day.id, kind: kind.value as Kind, label: i.label.value.trim(), startTime: i.start.value, endTime: i.end.value, ...whoBody(i.who.value as Who),
      tagline: i.tag.value,
    };
    void run(
      add,
      async () => {
        await api<Checkpoint>('/api/admin/checkpoints', { body });
        toast(`${body.label} added to ${day.label}`, 'ok');
        await reload();
      },
      err,
    );
  };
  return h(
    'tr',
    { class: 'add-row' },
    h('td', null),
    h('td', null, kind),
    h('td', null, i.label, i.tag, err),
    h('td', null, i.start.el),
    h('td', null, i.end.el),
    h('td', null, i.who),
    h('td', null),
    h('td', { class: 'row-actions' }, add),
  );
}

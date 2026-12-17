// Registrants: paginated list with search and event filter, and the per-person detail view.

import {
  KINDS, KIND_BIT, KIND_LABEL, api, canCheckInAt, fmtDay, fmtTime, fmtTimeSec, h, isRegistrantSort, mount, regCode, toast, utcToIst, windowOrder, type Kind, type RegistrantSort, tips,
} from '../lib';
import type {
  CheckinTag, Checkpoint, CheckpointsResponse, Day, EditPerson, HistoryItem, RegistrantDetail, RegistrantFacets, RegistrantPage, RegistrantStatus,
} from '../../shared/api';
import {
  IST,
  app,
  checkpoints,
  confirmDialog,
  copyWithToast,
  failed,
  icon,
  kindChips,
  kindOptions,
  loading,
  nf,
  openDialog,
  pageHead,
  promptDialog,
  run,
  stamp,
  status,
  type View,
} from './ui';

let listHash = '#/people';

export const people: View = (root, ctx) => (ctx.id ? detail(root, ctx.id) : list(root, ctx.params));

// ---------- List ----------

/** Sortable columns: header text, and what ascending and descending put first. */
const COLUMNS: [RegistrantSort, string, string, string][] = [
  ['name', 'Name', 'A to Z', 'Z to A'],
  ['email', 'Email', 'A to Z', 'Z to A'],
  ['college', 'College', 'A to Z', 'Z to A'],
  ['registered', 'Registered for', 'conference only first', 'quiz first'],
  ['emailed', 'Emailed', 'not yet first', 'latest first'],
  ['checked_in', 'Checked in', 'not yet first', 'latest first'],
];

/** The registrants list of one college. */
export const collegeHash = (college: string) => `#/people?${new URLSearchParams({ college })}`;

const cancelledChip = () => h('span', { class: 'chip chip-sm chip-err' }, 'Cancelled');

/** Marks someone added on the dashboard rather than from the sheet. */
export const byHandChip = () => h('span', { class: 'chip chip-sm chip-hand', title: 'Added by hand on the dashboard, not from the registration sheet' }, 'Added by hand');

const STATUS: Record<RegistrantStatus, string> = {
  in: 'Checked in',
  out: 'Not checked in yet',
  no_email: 'No usable email',
  not_emailed: 'Pass not emailed yet',
  cancelled: 'Cancelled',
  held: 'Email waiting for Send',
  queued: 'In the mail queue',
};

function list(root: HTMLElement, params: URLSearchParams) {
  let q = params.get('q') ?? '';
  let event = params.get('event') ?? '';
  let college = params.get('college') ?? '';
  let status = params.get('status') ?? '';
  let source = params.get('source') ?? '';
  let at = params.get('at') ?? '';
  // Sheet columns: f.Batch=IV BPT
  const sheet = new Map([...params].filter(([k, v]) => k.startsWith('f.') && v).map(([k, v]) => [k.slice(2), v]));
  let page = Math.max(1, parseInt(params.get('page') ?? '1', 10) || 1);
  // "" is the default (name, A to Z); "-college" is college Z to A.
  let sort = isRegistrantSort((params.get('sort') ?? '').replace(/^-/, '')) ? (params.get('sort') as string) : '';
  let req = 0;
  let debounce = 0;

  const search = h('input', {
    type: 'search',
    placeholder: 'Search name, email or registration code',
    value: q,
    'aria-label': 'Search name, email or registration code',
    autocomplete: 'off',
    oninput: () => {
      clearTimeout(debounce);
      debounce = window.setTimeout(() => {
        q = search.value.trim();
        page = 1;
        void load();
      }, 300);
    },
  });
  const filter = h(
    'select',
    {
      'aria-label': 'Event',
      class: event ? 'is-set' : '',
      onchange: () => {
        event = filter.value;
        filter.classList.toggle('is-set', !!event);
        clear.classList.toggle('hidden', !anyFilter());
        page = 1;
        void load();
      },
    },
    kindOptions(event, 'All events'),
  );
  const changed = () => {
    page = 1;
    void load();
  };
  /** A filter select: "All …" first, then each value with how many people have it. */
  const pick = (label: string, all: string, current: string, values: { value: string; n?: number; text?: string }[], set: (v: string) => void) => {
    const sel = h(
      'select',
      { 'aria-label': label, title: label, class: current ? 'is-set' : '' },
      h('option', { value: '' }, all),
      values.map((v) => h('option', { value: v.value, selected: v.value === current }, `${v.text ?? v.value}${v.n !== undefined ? ` (${nf(v.n)})` : ''}`)),
    );
    sel.onchange = () => {
      sel.classList.toggle('is-set', !!sel.value);
      set(sel.value);
      changed();
      clear.classList.toggle('hidden', !anyFilter());
    };
    return sel;
  };
  const statusSel = pick('Status', 'Any status', status, (Object.keys(STATUS) as RegistrantStatus[]).map((k) => ({ value: k, text: STATUS[k] })), (v) => (status = v));
  const sourceSel = pick('Added', 'From the sheet or by hand', source, [{ value: 'sheet', text: 'From the sheet' }, { value: 'hand', text: 'Added by hand' }], (v) => (source = v));
  // On phones the table has no header row, so sorting is a menu there.
  const sortSel = h(
    'select',
    { class: 'sort-sm', 'aria-label': 'Sort', title: 'Sort', onchange: () => setSort(sortSel.value) },
    COLUMNS.flatMap(([key, label, up, down]) => [
      h('option', { value: key, selected: (sort || 'name') === key }, `${label}: ${up}`),
      h('option', { value: '-' + key, selected: sort === '-' + key }, `${label}: ${down}`),
    ]),
  );
  const atBox = h('span', { class: 'toolbar-facets' });
  const facetBox = h('span', { class: 'toolbar-facets' });
  const anyFilter = () => !!(q || event || college || status || source || at || sheet.size);
  const csv = h('a', { class: 'btn btn-sm csv-btn', href: '/api/admin/registrants.csv', download: '', title: 'This list with its filters, every page' }, 'Download list (CSV)');
  const clear = h('a', { href: '#/people', class: `small${anyFilter() ? '' : ' hidden'}` }, 'Clear filters');
  const count = h('span', { class: 'muted small', 'aria-live': 'polite' });
  const box = h('div', { class: 'panel' }, loading());
  const pager = h('div', { class: 'pager' });
  mount(
    root,
    pageHead('Registrants', count, csv, h('a', { class: 'btn btn-sm', href: '#/add' }, 'Add person')),
    tips('people', [
      { id: 'college', text: 'Click a college to see everyone from it', target: '.p-college a' },
      { id: 'csv', text: 'Filters combine; Download list gives you the list as shown', target: '.csv-btn' },
    ], '/help#organisers'),
    h('div', { class: 'toolbar' }, h('div', { class: 'toolbar-search' }, search), filter, atBox, facetBox, statusSel, sourceSel, sortSel, clear),
    box,
    pager,
  );

  // Who checked in at one window: attendance for that session or meal.
  void checkpoints()
    .then((r) => {
      if (!r.checkpoints.length) return;
      const dayLabel = new Map(r.days.map((d) => [d.id, d.label]));
      mount(
        atBox,
        pick('Checked in at', 'Checked in anywhere or not', at, r.checkpoints.map((c) => ({ value: String(c.id), text: `${dayLabel.get(c.dayId) ?? ''}: ${c.label}` })), (v) => (at = v)),
      );
    })
    .catch(() => {});

  // Colleges and the sheet's category columns (Registration Type, Quiz Category, Batch), from the data.
  void api<RegistrantFacets>('/api/admin/registrants/facets')
    .then((f) => {
      const cats = f.categories.map((c) =>
        pick(c.column, `Any ${c.column.toLowerCase()}`, sheet.get(c.column) ?? '', c.values, (v) => (v ? sheet.set(c.column, v) : sheet.delete(c.column))),
      );
      // A college from a link that the list no longer has still shows as chosen.
      const colleges = college && !f.colleges.some((x) => x.value === college) ? [...f.colleges, { value: college, n: 0 }] : f.colleges;
      mount(facetBox, f.colleges.length ? pick('College', 'All colleges', college, colleges, (v) => (college = v)) : null, cats);
    })
    .catch(() => {});

  function query(withPage: boolean) {
    const qs = new URLSearchParams();
    if (q) qs.set('q', q);
    if (event) qs.set('event', event);
    if (college) qs.set('college', college);
    if (status) qs.set('status', status);
    if (source) qs.set('source', source);
    if (at) qs.set('at', at);
    for (const [k, v] of sheet) qs.set(`f.${k}`, v);
    if (sort) qs.set('sort', sort);
    if (withPage || page > 1) qs.set('page', String(page));
    return qs.toString();
  }

  async function load() {
    const n = ++req;
    const hq = query(false);
    listHash = `#/people${hq ? '?' + hq : ''}`;
    csv.href = `/api/admin/registrants.csv${hq ? '?' + hq : ''}`;
    history.replaceState(null, '', listHash);
    try {
      const r = await api<RegistrantPage>(`/api/admin/registrants?${query(true)}`);
      if (n !== req) return;
      render(r);
    } catch (e) {
      if (n === req) mount(box, failed(e, () => void load()));
    }
  }

  const sortKey = () => (sort.replace(/^-/, '') || 'name') as RegistrantSort;
  function setSort(next: string) {
    sort = next === 'name' ? '' : next;
    sortSel.value = sort || 'name';
    page = 1;
    void load();
  }
  /** A column header that sorts the list: first click A to Z (or "not yet" first), again for the other way. */
  function sortHead([key, label, up, down]: (typeof COLUMNS)[number]) {
    const on = sortKey() === key;
    const desc = on && sort.startsWith('-');
    const next = on && !desc ? '-' + key : key;
    return h(
      'th',
      { 'aria-sort': on ? (desc ? 'descending' : 'ascending') : 'none' },
      h(
        'button',
        { type: 'button', class: 'th-sort', title: `Sort by ${label.toLowerCase()}: ${on && !desc ? down : up}`, onclick: () => setSort(next) },
        label,
        h('span', { class: 'sort-ind', 'aria-hidden': 'true' }, on ? (desc ? '↓' : '↑') : '↕'),
      ),
    );
  }

  function go(p: number) {
    page = p;
    void load();
    root.scrollIntoView({ block: 'start' });
  }

  function render(r: RegistrantPage) {
    const filtered = anyFilter();
    clear.classList.toggle('hidden', !filtered);
    count.textContent = filtered ? `${nf(r.total)} found` : `${nf(r.total)} registered`;
    if (!r.rows.length) {
      mount(
        box,
        h(
          'p',
          { class: 'panel-body muted' },
          filtered
            ? `Nobody matches${q ? ` “${q}”` : ''}${event ? ` for ${KIND_LABEL[event as Kind] ?? event}` : ''}${college || status || source || at || sheet.size ? ' with these filters' : ''}.`
            : ['No registrations yet. ', h('a', { href: '#/import' }, 'Import the Excel export'), '.'],
        ),
      );
      mount(pager);
      return;
    }
    mount(
      box,
      h(
        'div',
        { class: 'table-wrap' },
        h(
          'table',
          { class: 'people stack-sm' },
          h(
            'thead',
            null,
            h('tr', null, COLUMNS.map(sortHead)),
          ),
          h(
            'tbody',
            null,
            r.rows.map((p) =>
              h(
                'tr',
                {
                  class: 'clickable',
                  onclick: (ev: MouseEvent) => {
                    if (!(ev.target as Element).closest('a')) location.hash = `#/people/${p.id}`;
                  },
                },
                h('td', { class: 'p-name' }, h('a', { href: `#/people/${p.id}` }, p.name), p.byHand ? [' ', byHandChip()] : null, p.cancelled ? [' ', cancelledChip()] : null),
                h('td', { class: 'p-email' }, p.email || h('span', { class: 'warn-text' }, 'No email')),
                h(
                  'td',
                  { class: 'p-college' },
                  p.institution ? h('a', { href: collegeHash(p.institution), title: `Everyone from ${p.institution}` }, p.institution) : h('span', { class: 'muted' }, '–'),
                ),
                h('td', null, kindChips(p.regs)),
                h(
                  'td',
                  null,
                  p.emailed
                    ? h('span', null, h('span', { 'aria-hidden': 'true', class: 'ok-mark' }, icon.check + ' '), 'Yes')
                    : h('span', { class: 'muted' }, p.email ? 'Not yet' : p.passGiven ? 'Given another way' : 'No'),
                ),
                h('td', { class: 'p-ck' }, checkinTags(p.checkins)),
              ),
            ),
          ),
        ),
      ),
    );
    const pages = Math.max(1, Math.ceil(r.total / r.pageSize));
    const from = (r.page - 1) * r.pageSize + 1;
    const to = Math.min(r.total, from + r.rows.length - 1);
    mount(
      pager,
      h('span', { class: 'muted small num' }, `${nf(from)}–${nf(to)} of ${nf(r.total)}`),
      pages > 1
        ? h(
            'span',
            { class: 'pager-btns' },
            h('button', { class: 'btn btn-sm', type: 'button', disabled: r.page <= 1, onclick: () => go(r.page - 1) }, '← Previous'),
            h('span', { class: 'small num' }, `Page ${r.page} of ${pages}`),
            h('button', { class: 'btn btn-sm', type: 'button', disabled: r.page >= pages, onclick: () => go(r.page + 1) }, 'Next →'),
          )
        : null,
    );
  }

  void load();
  return () => clearTimeout(debounce);
}

// ---------- Detail ----------

/** "Day 1" followed by the events they checked in for that day, as tags in each event's colour. */
export function checkinTags(list: CheckinTag[]) {
  if (!list.length) return h('span', { class: 'muted' }, 'Not yet');
  const byDay = new Map<string, CheckinTag[]>();
  for (const c of list) byDay.set(c.day, [...(byDay.get(c.day) ?? []), c]);
  return h(
    'span',
    { class: 'ck' },
    [...byDay].map(([day, cs]) =>
      h(
        'span',
        { class: 'ck-day' },
        h('span', { class: 'ck-dl' }, day),
        h('span', { class: 'ck-ev' }, cs.map((c) => h('span', { class: `chip chip-sm chip-k k-${c.kind}`, title: `Checked in at ${fmtTime(c.at)}${IST}` }, c.label))),
      ),
    ),
  );
}

const SOURCE = { scan: 'Scanner', manual: 'Manual check-in' } as const;

function resultChip(r: HistoryItem['result']) {
  switch (r) {
    case 'ok':
      return status('ok', 'Checked in', icon.check);
    case 'duplicate_flagged':
      return status('warn', 'Flagged duplicate', icon.warn);
    case 'undone':
      return status('', 'Undone');
    case 'duplicate':
      return status('err', 'Duplicate', icon.cross);
    case 'not_eligible':
      return status('err', 'Not eligible', icon.cross);
    case 'no_window':
      return status('warn', 'Outside window', icon.warn);
  }
}

function detail(root: HTMLElement, id: string) {
  const back = h('a', { class: 'back', href: listHash }, '← Registrants');
  const body = h('div', { class: 'stack' }, loading());
  mount(root, back, body);

  async function load() {
    const [d, cps] = await Promise.all([
      api<RegistrantDetail>(`/api/admin/registrants/${encodeURIComponent(id)}`),
      checkpoints().catch(() => null as CheckpointsResponse | null),
    ]);
    document.title = `${d.name} · Registrants`;
    mount(body, render(d, cps));
  }
  const first = () => load().catch((e) => mount(body, failed(e, () => (mount(body, loading()), void first()))));
  void first();

  function render(d: RegistrantDetail, cps: CheckpointsResponse | null) {
    const days = new Map<string, Day>((cps?.days ?? []).map((x) => [x.date, x]));
    const sub = [d.email, d.phone].filter(Boolean).join(' · ');
    const collegeLink = d.institution
      ? h('a', { href: collegeHash(d.institution), title: `Everyone from ${d.institution}` }, d.institution)
      : null;
    const okCount = d.history.filter((x) => x.result === 'ok').length;
    return [
      h(
        'div',
        { class: 'person-head' },
        h(
          'div',
          null,
          h('h1', null, d.name, d.byHand ? [' ', byHandChip()] : null, d.cancelled ? [' ', cancelledChip()] : null),
          h('p', { class: 'muted' }, sub, sub && collegeLink ? ' · ' : '', collegeLink),
        ),
        h(
          'div',
          { class: 'page-tools' },
          h('button', { class: 'btn btn-sm', type: 'button', onclick: () => void editPerson(d, () => void load()) }, 'Edit details'),
          h('button', { class: 'btn btn-sm', type: 'button', onclick: () => copyWithToast(d.passUrl, 'Pass link copied') }, 'Copy link'),
          h('button', { class: 'btn btn-sm', type: 'button', onclick: () => void showQr(d) }, 'Show QR'),
          h('a', { class: 'btn btn-sm', href: d.passUrl, target: '_blank', rel: 'noopener' }, 'Open pass ↗'),
          cancelButton(d, () => void load()),
        ),
      ),
      d.cancelled
        ? h(
            'div',
            { class: 'notice notice-warn' },
            h('strong', null, 'Registration cancelled'),
            ` ${stamp(d.cancelled.at)}${d.cancelled.by ? ` by ${d.cancelled.by}` : ''}${d.cancelled.note ? `: “${d.cancelled.note}”` : ''}. `,
            'Their pass does not work, the scanner and the help desk turn them away, and they are left out of every count and the pass emails.',
          )
        : null,
      h(
        'div',
        { class: 'detail-grid' },
        h(
          'section',
          { class: 'panel' },
          h('div', { class: 'panel-head' }, h('h2', null, 'Pass')),
          h(
            'dl',
            { class: 'facts' },
            fact('Registration code', h('b', { class: 'num' }, regCode(d.id))),
            fact('Pass link', h('code', { class: 'break' }, d.passUrl)),
            fact('Registered for', kindChips(d.regs)),
            fact('Emailed', emailedFact(d, () => void load())),
            d.byHand
              ? fact('Added', [byHandChip(), ' ', stamp(d.createdAt), d.byHand.by ? h('span', { class: 'muted' }, `, by ${d.byHand.by}`) : null])
              : fact('Imported', [stamp(d.createdAt), d.upload ? h('span', { class: 'muted' }, ` from ${d.upload.filename}`) : null]),
            fact('Check-ins', okCount ? `${okCount}` : h('span', { class: 'muted' }, 'None yet')),
          ),
        ),
        eligibility(d, cps),
      ),
      historyPanel(d, days, () => void load()),
      rawPanel(d.raw),
    ];
  }
  return undefined;
}

function fact(label: string, value: Node | string | (Node | string | null)[]) {
  return h('div', { class: 'fact' }, h('dt', null, label), h('dd', null, value));
}

function eligibility(d: RegistrantDetail, cps: CheckpointsResponse | null) {
  const head = h('div', { class: 'panel-head' }, h('h2', null, 'Eligibility by window'));
  if (!cps) return h('section', { class: 'panel' }, head, h('p', { class: 'panel-body muted' }, 'Could not load the windows.'));
  if (!cps.checkpoints.length) return h('section', { class: 'panel' }, head, h('p', { class: 'panel-body muted' }, 'No windows set up yet.'));
  const dayById = new Map(cps.days.map((x) => [x.id, x]));
  // The same rule as the scanner: quiz-day meals ask for the quiz, not the meal.
  const can = (c: Checkpoint) => canCheckInAt(c, d.eligibility, d.raw);
  const inAt = (c: Checkpoint) => d.history.find((x) => x.checkpointId === c.id && x.result === 'ok');
  const list = [...cps.checkpoints].sort(windowOrder);
  return h(
    'section',
    { class: 'panel' },
    head,
    h(
      'div',
      { class: 'table-wrap' },
      h(
        'table',
        { class: 'elig' },
        h('thead', null, h('tr', null, h('th', null, 'Day'), h('th', null, 'Window'), h('th', null, 'Eligible'), h('th', null, 'Checked in'))),
        h(
          'tbody',
          null,
          list.map((c) => {
            const day = dayById.get(c.dayId);
            const hit = inAt(c);
            return h(
              'tr',
              null,
              h('td', { class: 'muted' }, day ? day.label : ''),
              h('td', null, c.label, h('span', { class: 'muted small' }, ` ${fmtTime(c.start)}–${fmtTime(c.end)}${IST}`)),
              h('td', null, c.everyone ? status('', 'Everyone') : can(c) ? status('ok', 'Yes', icon.check) : status('err', 'No', icon.cross)),
              h('td', null, hit ? h('span', null, h('span', { class: 'ok-mark', 'aria-hidden': 'true' }, icon.check + ' '), fmtTime(hit.at) + IST) : h('span', { class: 'muted' }, '–')),
            );
          }),
        ),
      ),
    ),
  );
}

function historyPanel(d: RegistrantDetail, days: Map<string, Day>, reload: () => void) {
  const head = h('div', { class: 'panel-head' }, h('h2', null, 'History'), h('span', { class: 'muted small' }, 'Check-ins and rejected scans, newest first'));
  if (!d.history.length) return h('section', { class: 'panel' }, head, h('p', { class: 'panel-body muted' }, 'Not scanned or checked in yet.'));
  return h(
    'section',
    { class: 'panel' },
    head,
    h(
      'div',
      { class: 'table-wrap' },
      h(
        'table',
        { class: 'history stack-sm' },
        h('thead', null, h('tr', null, h('th', null, 'Time (IST)'), h('th', null, 'Window'), h('th', null, 'Result'), h('th', null, 'Via'), h('th', null, h('span', { class: 'sr-only' }, 'Actions')))),
        h(
          'tbody',
          null,
          d.history.map((x) => {
            const day = days.get(x.date);
            return h(
              'tr',
              { class: x.result === 'undone' ? 'is-undone' : '' },
              h('td', { class: 'tnum nowrap' }, `${fmtDay(utcToIst(x.at).date)} · ${fmtTimeSec(x.at)}`),
              h('td', null, x.label, h('span', { class: 'muted' }, ` · ${day ? day.label : fmtDay(x.date)}`)),
              h('td', null, resultChip(x.result), x.note ? h('div', { class: 'small muted' }, `Reason: ${x.note}`) : null),
              h('td', { class: 'small' }, SOURCE[x.source], h('div', { class: 'muted' }, [x.device, x.by].filter(Boolean).join(' · ') || '–')),
              h('td', { class: 'num' }, x.type === 'checkin' && x.result === 'ok' ? h('button', { class: 'btn btn-sm', type: 'button', onclick: () => void undo(d, x, reload) }, 'Undo') : null),
            );
          }),
        ),
      ),
    ),
  );
}

async function undo(d: RegistrantDetail, x: HistoryItem, reload: () => void) {
  const done = await promptDialog({
    title: 'Undo this check-in?',
    text: `${d.name}, ${x.label} at ${fmtTime(x.at)}${IST}. They can then check in again for this window. The record is kept, marked as undone.`,
    label: 'Reason',
    ok: 'Undo check-in',
    danger: true,
    required: true,
    submit: (reason) => api(`/api/admin/checkins/${encodeURIComponent(x.id)}/undo`, { body: { reason } }),
  });
  if (done !== null) {
    toast('Check-in undone', 'ok');
    reload();
  }
}

function rawPanel(raw: Record<string, string>) {
  const entries = Object.entries(raw ?? {});
  return h(
    'section',
    { class: 'panel' },
    h('div', { class: 'panel-head' }, h('h2', null, 'Registration form'), h('span', { class: 'muted small' }, 'As imported from the Excel row')),
    entries.length
      ? h(
          'div',
          { class: 'table-wrap' },
          h('table', { class: 'kv' }, h('tbody', null, entries.map(([k, v]) => h('tr', null, h('th', { scope: 'row' }, k), h('td', null, v === '' ? h('span', { class: 'muted' }, '–') : v))))),
        )
      : h('p', { class: 'panel-body muted' }, 'No form data stored.'),
  );
}

// ---------- Edit details ----------

/** Name, contact details and events. A changed email waits for "Send new emails" in the banner. */
function editPerson(d: RegistrantDetail, reload: () => void) {
  const input = (label: string, value: string, attrs: Record<string, unknown> = {}) => {
    const el = h('input', { type: 'text', autocomplete: 'off', value, ...attrs });
    return { el, field: h('div', { class: 'field' }, h('label', null, label, el)) };
  };
  const name = input('Name *', d.name, { required: true, maxlength: 200 });
  const email = input('Email', d.email, { type: 'email', maxlength: 254, placeholder: 'Leave empty if none' });
  const phone = input('Phone', d.phone ?? '', { type: 'tel', maxlength: 50 });
  const college = input('College', d.institution ?? '', { maxlength: 200 });
  const boxes = KINDS.map((k) => {
    const box = h('input', { type: 'checkbox', value: k, checked: (d.regs & KIND_BIT[k]) !== 0 });
    return { k, box, label: h('label', { class: 'check' }, box, ` ${KIND_LABEL[k]}`) };
  });
  return openDialog({
    title: `Edit ${d.name}`,
    wide: true,
    ok: 'Save',
    body: [
      h('div', { class: 'form-grid' }, name.field, email.field, phone.field, college.field),
      h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Registered for *'), h('div', { class: 'checks' }, boxes.map((b) => b.label))),
      h(
        'p',
        { class: 'small muted' },
        'A new email address does not send anything yet: it waits in the yellow bar at the top until someone presses Send new emails. A later Excel upload keeps these changes unless the Excel itself changes the same detail.',
      ),
    ],
    onOk: async () => {
      const regs = boxes.reduce((m, b) => (b.box.checked ? m | KIND_BIT[b.k] : m), 0);
      const body: EditPerson = { name: name.el.value, email: email.el.value, phone: phone.el.value, institution: college.el.value, regs };
      const r = await api<{ emailChanged: boolean; held: boolean }>(`/api/admin/registrants/${d.id}`, { method: 'PUT', body });
      toast(r.held ? 'Saved. Their pass email waits for Send new emails at the top.' : 'Saved', 'ok');
      app.refreshMail();
      reload();
    },
  });
}

// ---------- Email status and "Send again" ----------

/** "Pass given another way" for someone without a usable email, or undo it. */
export async function markPassGiven(id: number, given: boolean, btn: HTMLButtonElement, done: () => void) {
  await run(btn, async () => {
    await api(`/api/admin/registrants/${id}/pass-given`, { body: { given } });
    toast(given ? 'Marked: pass given another way' : 'Back on the “no usable email” list', 'ok');
    done();
  });
}

/** Dismiss the Email page's "no usable email" warning for these people (or all), or show it again. */
export async function dismissNoEmail(who: number[] | 'all', dismissed: boolean, btn: HTMLButtonElement, done: () => void) {
  await run(btn, async () => {
    const { changed } = await api<{ changed: number }>('/api/admin/email/no-email/dismiss', { body: who === 'all' ? { all: true, dismissed } : { ids: who, dismissed } });
    toast(
      dismissed
        ? `Dismissed: ${changed === 1 ? 'they are' : `${changed} people are`} under Dismissed warnings at the bottom of the Email page`
        : `Back on the “no usable email” list`,
      'ok',
    );
    done();
  });
}

function emailedFact(d: RegistrantDetail, reload: () => void) {
  if (!d.email) {
    if (d.passGiven) {
      const undo = h('button', { class: 'btn btn-sm', type: 'button' }, 'Undo');
      undo.onclick = () => void markPassGiven(d.id, false, undo, reload);
      return h('span', { class: 'emailed' }, `No usable email · pass given another way ${stamp(d.passGiven.at)}${d.passGiven.by ? ` by ${d.passGiven.by}` : ''} `, undo);
    }
    if (d.noEmailDismissed) {
      const back = h('button', { class: 'btn btn-sm', type: 'button' }, 'Show warning again');
      back.onclick = () => void dismissNoEmail([d.id], false, back, reload);
      return h('span', { class: 'emailed' }, `No usable email · not emailing them (warning dismissed ${stamp(d.noEmailDismissed.at)}${d.noEmailDismissed.by ? ` by ${d.noEmailDismissed.by}` : ''}) `, back);
    }
    const given = h('button', { class: 'btn btn-sm', type: 'button', title: 'They got their pass on WhatsApp or at the help desk; takes them off the Email page’s reminder' }, 'Pass given another way');
    given.onclick = () => void markPassGiven(d.id, true, given, reload);
    const skip = h('button', { class: 'btn btn-sm btn-ghost', type: 'button', title: 'You are not emailing them: takes them off the Email page’s warning' }, 'Dismiss warning');
    skip.onclick = () => void dismissNoEmail([d.id], true, skip, reload);
    return h(
      'span',
      { class: 'stack-tight' },
      h('span', { class: 'warn-text' }, 'No usable email in the registration sheet. Fix it there and upload the sheet again; the pass email then goes out. Or send them the pass yourself (Copy link, Show QR) and mark it: '),
      h('span', { class: 'row' }, given, skip),
    );
  }
  if (!d.emailedAt && d.mailHeld) return h('span', { class: 'warn-text' }, 'Not yet · waiting for Send new emails (the yellow bar at the top)');
  if (!d.emailedAt) return h('span', { class: 'muted' }, 'Not yet · in the queue for the mailer sheet and the next CSV export');
  const again = h('button', { class: 'btn btn-sm', type: 'button' }, 'Send again');
  again.onclick = async () => {
    const ok = await confirmDialog(
      `Send ${d.name}'s pass email again?`,
      'This marks them as not emailed. If the mailer sheet is running, they get the email again within about 10 minutes; otherwise they are in the next “not yet emailed” CSV export.',
      'Send again',
    );
    if (!ok) return;
    await run(again, async () => {
      await api(`/api/admin/registrants/${d.id}/resend`, { body: {} });
      toast('Queued to be emailed again', 'ok');
      reload();
    });
  };
  const via = d.emailedVia === 'mailer' ? ' by the mailer sheet' : d.emailedVia === 'csv' ? ' by mail merge' : '';
  return h('span', { class: 'emailed' }, `${stamp(d.emailedAt)}${via} `, again);
}

// ---------- QR (help desk: someone lost the email) ----------

export async function qrSvg(text: string): Promise<Element> {
  const { default: qrcode } = await import('qrcode-generator');
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  let path = '';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) path += `M${c} ${r}h1v1h-1z`;
  const q = 4;
  const size = n + q * 2;
  const wrap = document.createElement('div');
  wrap.innerHTML = `<svg viewBox="${-q} ${-q} ${size} ${size}" shape-rendering="crispEdges" role="img" aria-label="QR code for this pass"><rect x="${-q}" y="${-q}" width="${size}" height="${size}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
  return wrap.firstElementChild!;
}

async function showQr(d: RegistrantDetail) {
  const box = h('div', { class: 'qr-box' }, loading());
  void qrSvg(d.passUrl).then(
    (svg) => mount(box, svg),
    () => mount(box, h('p', { class: 'form-error' }, 'Could not draw the QR code. Use the pass link instead.')),
  );
  await openDialog({
    title: d.name,
    body: [box, h('p', { class: 'small muted center' }, 'Scan this at the entrance, or open the pass link on their phone.'), h('p', { class: 'center' }, h('code', { class: 'break small' }, d.passUrl))],
  });
}

/** Cancel a registration (with a reason), or restore a cancelled one. */
function cancelButton(d: RegistrantDetail, reload: () => void) {
  if (d.cancelled) {
    const b = h('button', { class: 'btn btn-sm', type: 'button' }, 'Restore registration');
    b.onclick = async () => {
      if (!(await confirmDialog(`Restore ${d.name}?`, 'Their pass works again and they count again.', 'Restore'))) return;
      await run(b, async () => {
        await api(`/api/admin/registrants/${d.id}/restore`, { body: {} });
        toast(`${d.name} restored`, 'ok');
        reload();
      });
    };
    return b;
  }
  const b = h('button', { class: 'btn btn-sm btn-ghost btn-danger', type: 'button' }, 'Cancel registration');
  b.onclick = async () => {
    const reason = await promptDialog({
      title: `Cancel ${d.name}’s registration?`,
      text: 'Their pass stops working, the scanner and the help desk turn them away, and they leave every count and the pass emails. Their history stays, and you can restore them later.',
      label: 'Reason (optional)',
      ok: 'Cancel registration',
      danger: true,
    });
    if (reason === null) return;
    await run(b, async () => {
      await api(`/api/admin/registrants/${d.id}/cancel`, { body: { reason } });
      toast(`${d.name} cancelled`, 'ok');
      reload();
    });
  };
  return b;
}

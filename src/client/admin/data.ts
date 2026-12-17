// Data: CSV exports, settings, and the purge after the event.

import { api, fmtDay, h, mount, toast } from '../lib';
import type { ChangesPage, Settings } from '../../shared/api';
import { app, checkpoints, confirmDialog, failed, loading, nf, pageHead, run, stamp, type View } from './ui';

export const data: View = (root) => {
  const settingsBox = h('div', { class: 'panel-body' }, loading());
  mount(
    root,
    pageHead('Data'),
    exportPanel(),
    h('section', { class: 'panel' }, h('div', { class: 'panel-head' }, h('h2', null, 'Settings')), settingsBox),
    changes(),
    // Deleting all data is for super admins.
    app.me?.super ? danger() : null,
  );

  async function loadSettings() {
    try {
      const s = await api<Settings>('/api/admin/settings');
      const name = h('input', { type: 'text', value: s.eventName, required: true, maxlength: 60, autocomplete: 'off' });
      const save = h('button', { class: 'btn btn-primary', type: 'submit' }, 'Save');
      const err = h('p', { class: 'form-error', role: 'alert' });
      mount(
        settingsBox,
        h(
          'form',
          {
            class: 'inline-form',
            onsubmit: (ev: Event) => {
              ev.preventDefault();
              const eventName = name.value.trim();
              if (!eventName) return void (err.textContent = 'The event needs a name.');
              void run(
                save,
                async () => {
                  const r = await api<Settings>('/api/admin/settings', { method: 'PUT', body: { eventName } });
                  name.value = r.eventName;
                  app.setEventName(r.eventName);
                  toast('Saved', 'ok');
                },
                err,
              );
            },
          },
          h('div', { class: 'field field-grow' }, h('label', null, 'Event name', name)),
          h('div', { class: 'field field-btn' }, save),
          h('p', { class: 'small muted form-hint' }, 'Shown on passes, the scanner and in emails.'),
          err,
        ),
      );
    } catch (e) {
      mount(settingsBox, failed(e, () => void loadSettings()));
    }
  }
  void loadSettings();
  return undefined;
};

/** Who changed which setting: windows, days, accounts, the practice clock, test passes, people. */
function changes() {
  const body = h('tbody');
  const table = h(
    'table',
    { class: 'stack-sm changes' },
    h('thead', null, h('tr', null, h('th', null, 'When'), h('th', null, 'Who'), h('th', null, 'What changed'))),
    body,
  );
  const more = h('button', { class: 'btn', type: 'button' }, 'Show older');
  const moreRow = h('div', { class: 'panel-body', hidden: true }, more);
  const box = h('div', { class: 'table-wrap' }, loading());
  let before = 0;
  async function load() {
    const r = await api<ChangesPage>(`/api/admin/changes${before ? `?before=${before}` : ''}`);
    if (!before && !r.changes.length) return void mount(box, h('p', { class: 'muted panel-body' }, 'Nothing changed yet. Changes to windows, accounts, test passes and people show here.'));
    if (!before) mount(box, table);
    for (const x of r.changes) {
      body.append(h('tr', null, h('td', { class: 'nowrap tnum' }, stamp(x.at)), h('td', null, x.by), h('td', null, x.what)));
    }
    before = r.changes.at(-1)?.id ?? before;
    moreRow.hidden = !r.more;
  }
  more.onclick = () => void run(more, load);
  load().catch((e) => mount(box, failed(e, () => void load())));
  return h(
    'section',
    { class: 'panel' },
    h('div', { class: 'panel-head' }, h('h2', null, 'Changes')),
    h(
      'div',
      { class: 'panel-body' },
      h(
        'p',
        { class: 'small muted' },
        'Who changed what, newest first: windows and days, accounts, the practice clock, test passes, and people added by hand, cancelled or restored. Check-ins are on each person’s page; uploads are in the ',
        h('a', { href: '#/import' }, 'upload log'),
        '.',
      ),
    ),
    box,
    moreRow,
  );
}

function danger() {
  const confirmInput = h('input', { type: 'text', autocomplete: 'off', spellcheck: false, 'aria-label': 'Type DELETE to confirm', placeholder: 'DELETE' });
  const btn = h('button', { class: 'btn btn-danger btn-solid', type: 'button', disabled: true }, 'Delete all personal data');
  const err = h('p', { class: 'form-error', role: 'alert' });
  confirmInput.addEventListener('input', () => (btn.disabled = confirmInput.value !== 'DELETE'));
  btn.onclick = async () => {
    if (confirmInput.value !== 'DELETE') return;
    if (!(await confirmDialog('Delete all personal data?', 'Every registration, check-in, scan, upload and email batch is deleted for good. Accounts, days and windows stay. Export first if you need a copy.', 'Delete everything', true))) return;
    await run(
      btn,
      async () => {
        await api('/api/admin/purge', { body: { confirm: 'DELETE' } });
        confirmInput.value = '';
        btn.disabled = true;
        toast('All personal data deleted', 'ok', 5000);
      },
      err,
    );
  };
  return h(
    'section',
    { class: 'panel danger-zone' },
    h('div', { class: 'panel-head' }, h('h2', null, 'Danger zone')),
    h(
      'div',
      { class: 'panel-body' },
      h('p', null, h('strong', null, 'After the event: delete all personal data. '), 'Registrations, check-ins, scans, uploads and email batches are removed. Accounts, days and windows stay. This cannot be undone.'),
      h('div', { class: 'row' }, h('div', { class: 'purge-input' }, confirmInput), btn),
      h('p', { class: 'small muted' }, 'Type DELETE in capitals to enable the button.'),
      err,
    ),
  );
}

// ---------- Export with choices ----------

type Layout = 'person' | 'log';
interface Choice { layout: Layout; who: 'all' | 'in' | 'out'; cols: string[]; include: string[] }
const PRESETS: { label: string; title: string; c: Choice }[] = [
  { label: 'Attendance for certificates', title: 'Who came: one row per person, with the time at each window', c: { layout: 'person', who: 'in', cols: ['contact', 'times', 'count'], include: ['ok'] } },
  { label: 'Everyone registered', title: 'One row per person, with contact details and registration', c: { layout: 'person', who: 'all', cols: ['contact', 'type'], include: ['ok'] } },
  { label: 'Check-ins only', title: 'One row per successful check-in', c: { layout: 'log', who: 'all', cols: [], include: ['ok'] } },
  { label: 'Everything that happened', title: 'Every check-in, turned-away scan, duplicate and undo', c: { layout: 'log', who: 'all', cols: [], include: ['ok', 'away', 'dup', 'undone'] } },
];

/** One export with choices: rows per person or per record, which days, who, which columns or records. */
function exportPanel(): HTMLElement {
  const body = h('div', { class: 'panel-body export stack' }, loading());
  const section = h('section', { class: 'panel' }, h('div', { class: 'panel-head' }, h('h2', null, 'Export')), body);
  void checkpoints().then(
    (cp) => mount(body, ...exportForm([...cp.days].sort((a, b) => a.date.localeCompare(b.date)))),
    (e) => mount(body, failed(e, () => location.reload())),
  );
  return section;
}

function exportForm(days: { id: number; date: string; label: string }[]): Node[] {
  const box = (label: string, value: string, checked: boolean) => {
    const el = h('input', { type: 'checkbox', value, checked });
    return { el, label: h('label', { class: 'check' }, el, ` ${label}`) };
  };
  const radio = (name: string, label: string, value: string, checked: boolean) => {
    const el = h('input', { type: 'radio', name, value, checked });
    return { el, label: h('label', { class: 'check' }, el, ` ${label}`) };
  };
  const group = (title: string, ...kids: (Node | null)[]) => h('div', { class: 'field' }, h('span', { class: 'field-label' }, title), h('div', { class: 'checks' }, ...kids));

  const byPerson = radio('ex-layout', 'One row per person', 'person', true);
  const byRecord = radio('ex-layout', 'One row per check-in record', 'log', false);
  const dayBoxes = days.map((d) => box(`${d.label} · ${fmtDay(d.date)}`, String(d.id), true));
  const who = h(
    'select',
    { 'aria-label': 'Who' },
    h('option', { value: 'all' }, 'Everyone registered'),
    h('option', { value: 'in' }, 'Only people who checked in'),
    h('option', { value: 'out' }, 'Only people who did not check in'),
  );
  const cols = [
    box('Time at each window', 'times', true),
    box('Number of windows attended', 'count', true),
    box('College, email and phone', 'contact', true),
    box('Registered for, and from the sheet or by hand', 'type', false),
  ];
  const recs = [
    box('Successful check-ins', 'ok', true),
    box('Turned away at a window (not registered for it, or closed)', 'away', false),
    box('Duplicates (already checked in, or checked in at two desks)', 'dup', false),
    box('Undone check-ins', 'undone', false),
  ];
  const extra = [box('Test passes', 'test', false), box('Cancelled registrations', 'cancelled', false), box('Deleted days and windows', 'deleted', false)];
  const personPart = h('div', { class: 'stack' }, h('div', { class: 'field' }, h('label', null, 'Who', who)), group('Columns', ...cols.map((x) => x.label)));
  const recordPart = h('div', { class: 'stack hidden' }, group('Records', ...recs.map((x) => x.label)));
  const rows = h('span', { class: 'muted small', 'aria-live': 'polite' });
  const download = h('a', { class: 'btn btn-primary', download: '' }, 'Download CSV');

  const query = () => {
    const qs = new URLSearchParams();
    const layout: Layout = byRecord.el.checked ? 'log' : 'person';
    qs.set('layout', layout);
    const picked = dayBoxes.filter((d) => d.el.checked).map((d) => d.el.value);
    // All days ticked: no filter, so deleted days come too when asked for.
    if (picked.length !== dayBoxes.length) qs.set('days', picked.join(','));
    if (layout === 'person') {
      qs.set('who', who.value);
      qs.set('cols', cols.filter((x) => x.el.checked).map((x) => x.el.value).join(','));
    } else qs.set('include', recs.filter((x) => x.el.checked).map((x) => x.el.value).join(','));
    for (const x of extra) if (x.el.checked) qs.set(x.el.value, '1');
    return qs.toString();
  };
  let seq = 0;
  let timer = 0;
  const refresh = () => {
    const log = byRecord.el.checked;
    personPart.classList.toggle('hidden', log);
    recordPart.classList.toggle('hidden', !log);
    const q = query();
    download.setAttribute('href', `/api/admin/export.csv?${q}`);
    clearTimeout(timer);
    timer = window.setTimeout(async () => {
      const n = ++seq;
      rows.textContent = 'Counting…';
      try {
        const r = await api<{ rows: number }>(`/api/admin/export.csv?${q}&count=1`);
        if (n === seq) rows.textContent = r.rows === 1 ? '1 row' : `${nf(r.rows)} rows`;
      } catch {
        if (n === seq) rows.textContent = '';
      }
    }, 250);
  };
  const apply = (c: Choice) => {
    (c.layout === 'log' ? byRecord : byPerson).el.checked = true;
    who.value = c.who;
    for (const x of cols) x.el.checked = c.cols.includes(x.el.value);
    for (const x of recs) x.el.checked = c.include.includes(x.el.value);
    refresh();
  };
  for (const el of [byPerson.el, byRecord.el, who, ...dayBoxes.map((d) => d.el), ...cols.map((x) => x.el), ...recs.map((x) => x.el), ...extra.map((x) => x.el)]) {
    el.addEventListener('change', refresh);
  }
  apply(PRESETS[0].c);

  return [
    h('p', { class: 'small muted' }, 'A CSV file for the organisers’ records, with what you pick below. Times are IST.'),
    h(
      'div',
      { class: 'row' },
      h('span', { class: 'small muted' }, 'Start from:'),
      PRESETS.map((p) => h('button', { class: 'btn btn-sm', type: 'button', title: p.title, onclick: () => apply(p.c) }, p.label)),
    ),
    group('Rows', byPerson.label, byRecord.label),
    days.length ? group('Days', ...dayBoxes.map((d) => d.label)) : null,
    personPart,
    recordPart,
    group('Also include', ...extra.map((x) => x.label)),
    h('div', { class: 'row' }, download, rows),
  ].filter((x): x is HTMLDivElement | HTMLParagraphElement => x !== null);
}

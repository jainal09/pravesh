// Data: CSV exports, settings, and the purge after the event.

import { api, h, mount, toast } from '../lib';
import type { ChangesPage, Settings } from '../../shared/api';
import { app, confirmDialog, failed, loading, pageHead, run, stamp, type View } from './ui';

export const data: View = (root) => {
  const settingsBox = h('div', { class: 'panel-body' }, loading());
  mount(
    root,
    pageHead('Data'),
    h(
      'section',
      { class: 'panel' },
      h('div', { class: 'panel-head' }, h('h2', null, 'Export')),
      h(
        'div',
        { class: 'panel-body' },
        h('p', { class: 'small muted' }, 'CSV files for the organizers’ records. Times are IST.'),
        h(
          'div',
          { class: 'row' },
          h('a', { class: 'btn btn-primary', href: '/api/admin/export/attendance.csv', download: '' }, 'Attendance (CSV)'),
          h('a', { class: 'btn', href: '/api/admin/export/registrations.csv', download: '' }, 'Registrations (CSV)'),
          h('a', { class: 'btn', href: '/api/admin/export/checkins.csv', download: '' }, 'Check-ins and scans (CSV)'),
        ),
        h(
          'p',
          { class: 'small muted' },
          h('strong', null, 'Attendance'),
          ': one row per person, sorted by college, with the time they checked in at each window and how many windows they came to. For certificates. To list who came to one window, use “Checked in at” on ',
          h('a', { href: '#/people' }, 'Registrants'),
          ' and download that list.',
        ),
      ),
    ),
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

// Data: CSV exports, settings, and the purge after the event.

import { api, h, mount, toast } from '../lib';
import type { Settings } from '../../shared/api';
import { app, confirmDialog, failed, loading, pageHead, run, type View } from './ui';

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
    danger(),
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

// Email: export CSV batches for a mail merge, then mark them as emailed.

import { api, h, mount, toast } from '../lib';
import type { EmailBatch, EmailSummary } from '../../shared/api';
import { confirmDialog, download, failed, loading, nf, pageHead, plural, run, stamp, type View } from './ui';

export const email: View = (root) => {
  const summary = h('div', null, loading());
  const batches = h('div', null);
  const template = h('div', null, loading());
  mount(
    root,
    pageHead('Email'),
    h('p', { class: 'lede' }, 'Pass links go out from the university mailbox by mail merge. Export a CSV, send it, then mark that batch as emailed so the next export has only new people.'),
    summary,
    h('section', { class: 'panel' }, h('div', { class: 'panel-head' }, h('h2', null, 'Batches')), batches),
    h('div', { class: 'two-col' }, h('section', { class: 'panel' }, h('div', { class: 'panel-head' }, h('h2', null, 'Email template')), template), howTo()),
  );

  async function load() {
    const s = await api<EmailSummary>('/api/admin/email');
    renderSummary(s);
    renderBatches(s.batches);
  }

  function renderSummary(s: EmailSummary) {
    const exportNew = h('button', { class: 'btn btn-primary', type: 'button', disabled: s.notEmailed === 0 }, `Export not-yet-emailed (CSV)`);
    const exportAll = h('button', { class: 'btn', type: 'button', disabled: s.total === 0 }, 'Export everyone (CSV)');
    const make = (btn: HTMLButtonElement, scope: 'new' | 'all') =>
      run(btn, async () => {
        const { batch } = await api<{ batch: EmailBatch }>('/api/admin/email/batches', { body: { scope } });
        download(`/api/admin/email/batches/${batch.id}/csv`);
        toast(`Batch ${batch.id}: ${plural(batch.count, 'person', 'people')}. Downloading the CSV.`, 'ok');
        await load();
      });
    exportNew.onclick = () => void make(exportNew, 'new');
    exportAll.onclick = () => void make(exportAll, 'all');
    mount(
      summary,
      h(
        'section',
        { class: 'panel figures-panel' },
        h(
          'div',
          { class: 'figures' },
          fig(s.total, 'Registered'),
          fig(s.emailed, 'Emailed'),
          fig(s.notEmailed, 'Not emailed yet'),
          h('div', { class: 'fig fig-actions' }, exportNew, exportAll, s.notEmailed === 0 && s.total ? h('span', { class: 'small muted' }, 'Everyone has been emailed.') : null),
        ),
      ),
    );
  }

  function renderBatches(list: EmailBatch[]) {
    if (!list.length) {
      mount(batches, h('p', { class: 'panel-body muted' }, 'No exports yet.'));
      return;
    }
    mount(
      batches,
      h(
        'div',
        { class: 'table-wrap' },
        h(
          'table',
          null,
          h('thead', null, h('tr', null, h('th', { class: 'num' }, 'Batch'), h('th', null, 'Created'), h('th', null, 'Scope'), h('th', { class: 'num' }, 'People'), h('th', null, 'By'), h('th', null, 'Status'), h('th', null, h('span', { class: 'sr-only' }, 'Actions')))),
          h(
            'tbody',
            null,
            list.map((b) => {
              const mark = h('button', { class: 'btn btn-sm btn-primary', type: 'button' }, 'Mark these as emailed');
              mark.onclick = async () => {
                const ok = await confirmDialog(
                  `Mark batch ${b.id} as emailed?`,
                  `${plural(b.count, 'person', 'people')} will be marked as emailed and left out of the next “not yet emailed” export. Do this after the mail merge has gone out.`,
                  'Mark as emailed',
                );
                if (!ok) return;
                await run(mark, async () => {
                  const r = await api<{ marked: number }>(`/api/admin/email/batches/${b.id}/mark`, { body: {} });
                  toast(`${plural(r.marked, 'person', 'people')} marked as emailed`, 'ok');
                  await load();
                });
              };
              return h(
                'tr',
                null,
                h('td', { class: 'num' }, `#${b.id}`),
                h('td', { class: 'nowrap' }, stamp(b.createdAt)),
                h('td', null, b.scope === 'new' ? 'Not yet emailed' : 'Everyone'),
                h('td', { class: 'num' }, nf(b.count)),
                h('td', null, b.by ?? '–'),
                h('td', null, b.markedAt ? h('span', { class: 'chip chip-ok' }, `✓ Emailed ${stamp(b.markedAt)}`) : h('span', { class: 'chip' }, 'Not marked')),
                h(
                  'td',
                  { class: 'row-actions' },
                  h('a', { class: 'btn btn-sm', href: `/api/admin/email/batches/${b.id}/csv`, download: '' }, 'CSV'),
                  b.markedAt ? null : mark,
                ),
              );
            }),
          ),
        ),
      ),
    );
  }

  async function loadTemplate() {
    try {
      const t = await api<{ subject: string; text: string; html: string }>('/api/admin/email/template');
      const frame = h('iframe', { class: 'mail-html', sandbox: '', title: 'HTML version of the email' });
      frame.srcdoc = t.html;
      mount(
        template,
        h(
          'div',
          { class: 'panel-body mail' },
          h('div', { class: 'mail-subject' }, h('span', { class: 'muted' }, 'Subject: '), t.subject),
          h('pre', { class: 'mail-text' }, t.text),
          t.html ? h('details', null, h('summary', null, 'HTML version'), frame) : null,
          h('p', { class: 'small muted' }, 'Shown for a sample person. The mail merge fills in each name and pass link.'),
        ),
      );
    } catch (e) {
      mount(template, h('div', { class: 'panel-body' }, failed(e, () => void loadTemplate())));
    }
  }

  const first = () => load().catch((e) => mount(summary, failed(e, () => (mount(summary, loading()), void first()))));
  void first();
  void loadTemplate();
  return undefined;
};

function fig(n: number, label: string) {
  return h('div', { class: 'fig' }, h('div', { class: 'fig-l' }, label), h('div', { class: 'fig-n num' }, nf(n)));
}

function howTo() {
  return h(
    'section',
    { class: 'panel' },
    h('div', { class: 'panel-head' }, h('h2', null, 'How to send')),
    h(
      'div',
      { class: 'panel-body howto' },
      h('h3', null, 'Gmail / Google Workspace'),
      h(
        'ol',
        null,
        h('li', null, 'Export the not-yet-emailed CSV.'),
        h('li', null, 'In a Google Sheet: File → Import → Upload the CSV, replace the current sheet.'),
        h('li', null, 'Run Pravesh → Send pass emails. The Apps Script and one-time setup are in ', h('code', null, 'docs/gmail-apps-script.md'), '.'),
        h('li', null, 'Back here, click “Mark these as emailed” on that batch.'),
      ),
      h('h3', null, 'Outlook / Microsoft 365'),
      h(
        'ol',
        null,
        h('li', null, 'Export the CSV.'),
        h('li', null, 'In Word: Mailings → Start Mail Merge → E-mail Messages, then Select Recipients → Use an Existing List and pick the CSV.'),
        h('li', null, 'Insert the name and pass_url fields, then Finish & Merge → Send Email Messages with To set to email.'),
        h('li', null, 'Mark the batch as emailed here.'),
      ),
      h('p', { class: 'small muted' }, 'Mailboxes have a daily sending limit. For a big batch, send part today and the rest tomorrow; only mark a batch once all of it has gone.'),
    ),
  );
}

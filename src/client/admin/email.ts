// Email: status of the Conference Mailer sheet, and CSV batches for a mail merge as the fallback.

import { api, h, mount, relTime, toast, tips } from '../lib';
import type { EmailBatch, EmailSummary, MailerStatus } from '../../shared/api';
import { confirmDialog, download, failed, loading, nf, pageHead, plural, run, stamp, type View } from './ui';

export const email: View = (root) => {
  const summary = h('div', null, loading());
  const mailer = h('div', null);
  const csvTools = h('div', { class: 'panel-body csv-tools' });
  const batches = h('div', null);
  const template = h('div', null, loading());
  mount(
    root,
    pageHead('Email'),
    tips('email', [{ id: 'mailer', text: 'Pass emails go out from the Conference Mailer sheet', target: '#mailer' }], '/help#email'),
    h('p', { class: 'lede' }, 'Pass links go out from the organiser’s own Google account through the Conference Mailer sheet. If the sheet cannot be used, export a CSV for a mail merge instead.'),
    summary,
    h('section', { class: 'panel', id: 'mailer' }, h('div', { class: 'panel-head' }, h('h2', null, 'Conference Mailer sheet')), mailer),
    h('section', { class: 'panel' }, h('div', { class: 'panel-head' }, h('h2', null, 'Fallback: CSV mail merge')), csvTools, batches),
    h('div', { class: 'two-col' }, h('section', { class: 'panel' }, h('div', { class: 'panel-head' }, h('h2', null, 'Suggested email text')), template), howTo()),
  );

  async function load() {
    const s = await api<EmailSummary>('/api/admin/email');
    renderSummary(s);
    mount(mailer, mailerStatus(s.mailer, s.notEmailed));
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
        h('div', { class: 'figures' }, fig(s.total, 'Registered'), fig(s.emailed, 'Emailed'), fig(s.notEmailed, 'Not emailed yet')),
      ),
      noEmailNotice(s),
    );
    mount(
      csvTools,
      h('p', { class: 'small muted' }, 'Export a CSV (name, email, pass_url), send it with any mail merge tool, then mark that batch as emailed so the next export has only new people.'),
      h('div', { class: 'row' }, exportNew, exportAll, s.notEmailed === 0 && s.total ? h('span', { class: 'small muted' }, 'Everyone has been emailed.') : null),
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
          { class: 'stack-sm' },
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
          h('p', { class: 'small muted' }, 'Shown for a sample person. The mailer sheet starts with this text in its Settings tab, where you can change it; {name}, {link}, {code} and {event} are filled in for each person. For a CSV mail merge, paste it into your mail merge tool.'),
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

const GUIDE = 'https://github.com/jainal09/pravesh/blob/main/mailer/README.md';

function mailerStatus(m: MailerStatus, waiting: number) {
  const now = Date.now();
  const recent = m.lastSeen !== null && now - m.lastSeen < 25 * 60_000; // the sheet runs every 10 minutes
  const state = !m.configured
    ? h('span', { class: 'chip' }, 'Switched off')
    : recent
      ? h('span', { class: 'chip chip-ok' }, '✓ Running')
      : !m.lastSeen
        ? h('span', { class: 'chip' }, 'Not connected yet')
        : waiting
          ? h('span', { class: 'chip chip-warn' }, 'Not running')
          : h('span', { class: 'chip' }, 'Stopped');
  const when = (t: number | null, none: string) => (t ? `${stamp(t)} (${relTime(t, now)})` : none);
  const fact = (k: string, v: Node | string) => h('div', { class: 'fact' }, h('dt', null, k), h('dd', null, v));
  return [
    h(
      'dl',
      { class: 'facts' },
      fact('Status', state),
      fact('Last checked in', when(m.lastSeen, 'Never')),
      fact('Last emails sent', when(m.lastSent, 'None yet')),
      fact('Waiting', waiting ? `${nf(waiting)} not emailed yet` : 'Nobody'),
    ),
    h(
      'p',
      { class: 'panel-body small muted mailer-note' },
      !m.configured
        ? 'Set the MAILER_KEY secret on the Worker to switch it on. '
        : m.lastSeen && !recent && waiting
          ? 'The sheet has not checked in for a while and people are waiting. In the sheet, choose Conference Mailer → Start sending. '
          : 'The sheet runs every 10 minutes under the organiser’s Google account and picks up new registrants by itself. ',
      h('a', { href: GUIDE, target: '_blank', rel: 'noopener' }, 'Setup guide ↗'),
    ),
  ];
}

function fig(n: number, label: string) {
  return h('div', { class: 'fig' }, h('div', { class: 'fig-n digits' }, nf(n)), h('div', { class: 'fig-l' }, label));
}

function howTo() {
  return h(
    'section',
    { class: 'panel' },
    h('div', { class: 'panel-head' }, h('h2', null, 'How to send')),
    h(
      'div',
      { class: 'panel-body howto' },
      h('h3', null, 'Conference Mailer sheet (Google Workspace)'),
      h(
        'ol',
        null,
        h('li', null, 'Open the prepared sheet’s copy link while signed in to the sending account, and make a copy.'),
        h('li', null, 'In the Settings tab, paste the API key you were given.'),
        h('li', null, 'Conference Mailer → Send one test email to me. Approve the permissions once (Google shows an “unverified app” screen; that is expected).'),
        h('li', null, 'Conference Mailer → Start sending. It sends in batches every 10 minutes until everyone has their pass, and keeps a log in the Log tab.'),
      ),
      h('p', { class: 'small' }, h('a', { href: GUIDE, target: '_blank', rel: 'noopener' }, 'Full setup guide ↗')),
      h('h3', null, 'Fallback: CSV mail merge'),
      h(
        'ol',
        null,
        h('li', null, 'Export the not-yet-emailed CSV above.'),
        h('li', null, 'Send it with a mail merge tool: Gmail’s mail merge if your Workspace edition has it, a mail merge add-on, or Word with Outlook (Mailings → Start Mail Merge → E-mail Messages).'),
        h('li', null, 'Back here, click “Mark these as emailed” on that batch.'),
      ),
      h('p', { class: 'small muted' }, 'Google Workspace accounts can send about 1,500 emails a day from a script. The sheet stops just short of that and carries on the next day.'),
    ),
  );
}

/** Who has no usable email, what the sheet says for them, and what to do about it. */
function noEmailNotice(s: EmailSummary) {
  if (!s.noEmail) return null;
  const more = s.noEmail - s.noEmailPeople.length;
  return h(
    'div',
    { class: 'notice notice-warn stack-tight' },
    h('div', null, h('strong', null, `! ${s.noEmail === 1 ? '1 person has' : `${nf(s.noEmail)} people have`} no usable email in the registration sheet`), ', so their pass email cannot go out:'),
    h(
      'ul',
      { class: 'plain-list' },
      s.noEmailPeople.map((p) =>
        h('li', null, h('a', { href: `#/people/${p.id}` }, p.name), p.typed ? h('span', { class: 'muted' }, ` (the sheet says “${p.typed}”)`) : h('span', { class: 'muted' }, ' (the email cell is empty)')),
      ),
      more > 0 ? h('li', { class: 'muted' }, `and ${nf(more)} more`) : null,
    ),
    h(
      'div',
      null,
      'Correct the email in the sheet and ',
      h('a', { href: '#/import' }, 'upload it again'),
      '; their pass email then goes out. Until then the help desk can show them their pass: open their name, then Show QR.',
    ),
  );
}

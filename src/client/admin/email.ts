// Email: status of the Conference Mailer sheet, and CSV batches for a mail merge as the fallback.

import { api, h, mount, relTime, toast, tips } from '../lib';
import { dismissNoEmail, markPassGiven } from './people';
import type { EmailBatch, EmailSummary, MailerStatus, SetAside } from '../../shared/api';
import { confirmDialog, download, failed, loading, nf, pageHead, plural, run, stamp, type View } from './ui';

export const email: View = (root) => {
  const summary = h('div', null, loading());
  const mailer = h('div', null);
  const csvTools = h('div', { class: 'panel-body csv-tools' });
  const batches = h('div', null);
  const template = h('div', null, loading());
  const aside = h('div', null);
  let asideOpen = false;
  mount(
    root,
    pageHead('Email'),
    tips('email', [{ id: 'mailer', text: 'Pass emails go out from the Conference Mailer sheet', target: '#mailer' }], '/help#email'),
    h('p', { class: 'lede' }, 'Pass links go out through the Gmail of the sending Google account, from the Conference Mailer sheet. If the sheet cannot be used, export a CSV for a mail merge instead.'),
    summary,
    h('section', { class: 'panel', id: 'mailer' }, h('div', { class: 'panel-head' }, h('h2', null, 'Conference Mailer sheet')), mailer),
    h('section', { class: 'panel' }, h('div', { class: 'panel-head' }, h('h2', null, 'Fallback: CSV mail merge')), csvTools, batches),
    h('div', { class: 'two-col' }, h('section', { class: 'panel' }, h('div', { class: 'panel-head' }, h('h2', null, 'Suggested email text')), template), howTo()),
    aside,
  );

  async function load() {
    const s = await api<EmailSummary>('/api/admin/email');
    renderSummary(s);
    mount(mailer, mailerStatus(s.mailer, s.notEmailed, s.queuePeople));
    renderBatches(s.batches);
    renderAside(s.setAside);
  }

  /** Warnings dismissed, and passes given another way: collapsed at the bottom, each can be taken back. */
  function renderAside(list: SetAside[]) {
    if (!list.length) return mount(aside);
    const reload = () => void load();
    const dismissed = list.filter((p) => p.why === 'dismissed');
    const all = h('button', { class: 'btn btn-sm', type: 'button' }, 'Show all again');
    all.onclick = () => void dismissNoEmail('all', false, all, reload);
    const details = h(
      'details',
      { class: 'panel set-aside', open: asideOpen },
      h('summary', { class: 'panel-head' }, h('h2', null, `Dismissed warnings (${nf(list.length)})`)),
      h(
        'div',
        { class: 'panel-body stack-tight' },
        h('p', { class: 'small muted' }, 'People without a usable email whom you are not emailing, or who got their pass another way. They are left out of the warning at the top.'),
        h(
          'ul',
          { class: 'plain-list' },
          list.map((p) => {
            const back = h('button', { class: 'btn btn-sm', type: 'button' }, p.why === 'given' ? 'Undo' : 'Show again');
            back.onclick = () => void (p.why === 'given' ? markPassGiven(p.id, false, back, reload) : dismissNoEmail([p.id], false, back, reload));
            return h(
              'li',
              null,
              h('a', { href: `#/people/${p.id}` }, p.name),
              h('span', { class: 'muted' }, ` ${p.why === 'given' ? 'pass given another way' : 'not emailing them'}, ${stamp(p.at)}${p.by ? ` by ${p.by}` : ''} `),
              back,
            );
          }),
        ),
        dismissed.length > 1 ? h('div', null, all) : null,
      ),
    );
    details.addEventListener('toggle', () => (asideOpen = details.open));
    mount(aside, details);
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
          fig(s.notEmailed, 'In the queue', '#/people?status=queued'),
          s.held ? fig(s.held, 'Waiting for Send new emails', '#/people?status=held') : null,
        ),
      ),
      noEmailNotice(s, () => void load()),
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

function mailerStatus(m: MailerStatus, waiting: number, queue: EmailSummary['queuePeople'] = []) {
  const now = Date.now();
  const recent = m.lastSeen !== null && now - m.lastSeen < 25 * 60_000; // the sheet runs every 10 minutes
  const state = !m.configured
    ? h('span', { class: 'chip' }, 'Switched off')
    : recent
      ? h('span', { class: 'chip chip-ok' }, waiting ? '✓ Sending' : '✓ All sent, watching for new people')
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
      fact(
        'In the queue',
        waiting
          ? h(
              'span',
              null,
              queue.flatMap((p, i) => [i ? ', ' : '', h('a', { href: `#/people/${p.id}` }, p.name)]),
              waiting > queue.length ? [` and ${nf(waiting - queue.length)} more (`, h('a', { href: '#/people?status=queued' }, 'see all'), ')'] : '',
              h('span', { class: 'muted' }, recent ? ' · goes out on the sheet’s next run, within 10 minutes' : ' · goes out once the sheet runs again'),
            )
          : 'Nobody',
      ),
    ),
    h(
      'p',
      { class: 'panel-body small muted mailer-note' },
      !m.configured
        ? 'Set the MAILER_KEY secret on the Worker to switch it on. '
        : m.lastSeen && !recent && waiting
          ? 'The sheet has not checked in for a while and people are waiting. In the sheet, choose Conference Mailer → Start sending. '
          : recent && !waiting
            ? 'Everyone in the queue has their pass. The sheet stays on and checks every 10 minutes: new people and changed emails go out after someone presses Send new emails (the yellow bar at the top), and Send again goes out at once. After the event, choose Conference Mailer → Stop sending in the sheet. '
            : 'The sheet sends a batch every 10 minutes from the sending Google account. New people (hand-added or from an Excel upload) and changed emails wait until someone presses Send new emails in the yellow bar at the top. Nobody is emailed twice. ',
      h('a', { href: GUIDE, target: '_blank', rel: 'noopener' }, 'Setup guide ↗'),
    ),
  ];
}

/** A figure; with `href`, it opens the list of those people. */
function fig(n: number, label: string, href?: string) {
  const kids = [h('div', { class: 'fig-n digits' }, nf(n)), h('div', { class: 'fig-l' }, label)];
  return href && n ? h('a', { class: 'fig fig-link', href, title: `Show who: ${label.toLowerCase()}` }, ...kids) : h('div', { class: 'fig' }, ...kids);
}

function howTo() {
  const li = (...parts: (Node | string)[]) => h('li', null, ...parts);
  return h(
    'section',
    { class: 'panel' },
    h('div', { class: 'panel-head' }, h('h2', null, 'How to send')),
    h(
      'div',
      { class: 'panel-body howto' },
      h('h3', null, 'Conference Mailer sheet'),
      h(
        'ol',
        null,
        li('Open the Conference Mailer sheet while signed in to the Google account that sends the passes (a college Google account).'),
        li(
          'Settings tab: the ', h('strong', null, 'API key'), '; a ', h('strong', null, 'From name'), ' such as QuizCon; the subject and body (keep ',
          h('code', null, '{name}'), ' and ', h('code', null, '{link}'), '); ', h('strong', null, 'Emails per run'), ' 30.',
        ),
        li(
          h('strong', null, 'Conference Mailer → Send a test email to another address…'),
          ' and send it to a personal Gmail that has never had mail from this account. Check it is in the inbox, not Spam. The first time, Google asks to approve “Send email on your behalf” and shows an “unverified app” screen; that is expected (Advanced → Go to Conference Mailer → Allow).',
        ),
        li(
          h('strong', null, 'Conference Mailer → Start sending'),
          '. It emails 30 people every 10 minutes until everyone has their pass (about 2 hours for 330 people), on Google’s servers: the laptop can be closed. Leave it on until after the event.',
        ),
        li(
          h('strong', null, 'Later changes:'),
          ' new people (Add person or an Excel upload) and edited email addresses wait in the yellow bar at the top of every page. Press ', h('strong', null, 'Send new emails'),
          ' there and the sheet emails them on its next run. Send again on a person’s page goes out at once.',
        ),
      ),
      h(
        'p',
        { class: 'small' },
        'Progress: the sheet’s Settings tab (Last run, Last result), its Log tab (one row per email), and this page. ',
        h('a', { href: GUIDE, target: '_blank', rel: 'noopener' }, 'Full setup guide ↗'),
      ),
      h('h3', null, 'If the emails land in Spam'),
      h(
        'ul',
        null,
        li(
          'The sheet must send through the Gmail API: its ', h('code', null, 'appsscript.json'),
          ' switches on the Gmail service. Emails sent by Apps Script’s own mail service (MailApp) went to Spam in tests, while the same text typed in Gmail or sent through the Gmail API landed in the inbox.',
        ),
        li('Write it as a letter from people: the event, the dates and place, a contact name and phone, and “reply to this email”. Keep [Test] and similar out of the subject.'),
        li('Tell people in the WhatsApp groups who the email comes from and to check Spam; each “Not spam” helps the emails after it.'),
      ),
      h('h3', null, 'Fallback: CSV mail merge'),
      h(
        'ol',
        null,
        li('Export the not-yet-emailed CSV above.'),
        li('Send it with a mail merge tool: Gmail’s mail merge if your Workspace edition has it, a mail merge add-on, or Word with Outlook (Mailings → Start Mail Merge → E-mail Messages).'),
        li('Back here, click “Mark these as emailed” on that batch.'),
      ),
      h(
        'p',
        { class: 'small muted' },
        'The sheet sends at most 1,500 emails in any 24 hours (a college Google account may send 2,000 a day in all) and carries on by itself after that. A personal Gmail account allows far fewer, about 500 a day.',
      ),
    ),
  );
}

/** Who has no usable email, what the sheet says for them, and what to do about it. */
function noEmailNotice(s: EmailSummary, reload: () => void) {
  const setAside = s.passGiven + s.dismissed;
  const aside = setAside
    ? h('p', { class: 'small muted' }, `${setAside === 1 ? '1 person' : `${nf(setAside)} people`} without a usable email ${setAside === 1 ? 'is' : 'are'} under `, h('a', { href: '#', onclick: openAside }, 'Dismissed warnings'), ' at the bottom of this page.')
    : null;
  if (!s.noEmail) return aside;
  const giveBtn = (id: number) => {
    const b = h('button', { class: 'btn btn-sm', type: 'button', title: 'They got their pass on WhatsApp or at the help desk' }, 'Pass given another way');
    b.onclick = () => void markPassGiven(id, true, b, reload);
    return b;
  };
  const skipBtn = (id: number) => {
    const b = h('button', { class: 'btn btn-sm btn-ghost', type: 'button', title: 'You are not emailing them: moves them to Dismissed warnings at the bottom' }, 'Dismiss');
    b.onclick = () => void dismissNoEmail([id], true, b, reload);
    return b;
  };
  const all = h('button', { class: 'btn btn-sm', type: 'button', title: 'You are not emailing any of them: moves them all to Dismissed warnings at the bottom' }, 'Dismiss all');
  all.onclick = () => void dismissNoEmail('all', true, all, reload);
  const more = s.noEmail - s.noEmailPeople.length;
  return h(
    'div',
    { class: 'notice notice-warn stack-tight' },
    h(
      'div',
      { class: 'notice-head' },
      h('div', null, h('strong', null, `! ${s.noEmail === 1 ? '1 person has' : `${nf(s.noEmail)} people have`} no usable email in the registration sheet`), ', so their pass email cannot go out:'),
      s.noEmail > 1 ? all : null,
    ),
    h(
      'ul',
      { class: 'plain-list' },
      s.noEmailPeople.map((p) =>
        h(
          'li',
          null,
          h('a', { href: `#/people/${p.id}` }, p.name),
          p.typed ? h('span', { class: 'muted' }, ` (the sheet says “${p.typed}”) `) : h('span', { class: 'muted' }, ' (the email cell is empty) '),
          giveBtn(p.id),
          ' ',
          skipBtn(p.id),
        ),
      ),
      more > 0 ? h('li', { class: 'muted' }, `and ${nf(more)} more`) : null,
    ),
    h(
      'div',
      null,
      'Correct the email in the sheet and ',
      h('a', { href: '#/import' }, 'upload it again'),
      '; their pass email then goes out. Or send them the pass yourself (open their name: Copy link to send on WhatsApp, or Show QR at the help desk) and press Pass given another way. Not emailing someone? Press Dismiss: they move to Dismissed warnings at the bottom of this page.',
    ),
    aside,
  );
}

/** Open the Dismissed warnings list at the bottom and scroll to it. */
function openAside(e: Event) {
  e.preventDefault();
  const d = document.querySelector<HTMLDetailsElement>('details.set-aside');
  if (!d) return;
  d.open = true;
  d.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

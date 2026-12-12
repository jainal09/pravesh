// Admin dashboard: shell, hash router and section loading.

import './base.css';
import './admin.css';
import { $, api, h, mount, themeSwitch } from './lib';
import type { HeldMail, Me } from '../shared/api';
import { app, confirmDialog, errMsg, failed, loading, nf, run, type View, type ViewCtx } from './admin/ui';
import { toast } from './lib';
import { overview } from './admin/overview';
import { people } from './admin/people';
import { windows } from './admin/windows';
import { email } from './admin/email';
import { duplicates } from './admin/duplicates';
import { accounts } from './admin/accounts';
import { data } from './admin/data';
import { testPasses } from './admin/testpasses';

type Loader = () => Promise<View>;

const SECTIONS: { key: string; label: string; view: View | Loader; lazy?: boolean }[] = [
  { key: 'overview', label: 'Overview', view: overview },
  { key: 'people', label: 'Registrants', view: people },
  { key: 'add', label: 'Add person', view: () => import('./admin/addperson').then((m) => m.addPerson), lazy: true },
  { key: 'windows', label: 'Windows', view: windows },
  // Import pulls in the mapping code; SheetJS itself loads only when a file is picked.
  { key: 'import', label: 'Import', view: () => import('./admin/import').then((m) => m.importView), lazy: true },
  { key: 'email', label: 'Email', view: email },
  { key: 'duplicates', label: 'Duplicates', view: duplicates },
  { key: 'test', label: 'Test passes', view: testPasses },
  { key: 'accounts', label: 'Accounts', view: accounts },
  { key: 'data', label: 'Data', view: data },
];

const main = $('#main');
const nav = $('#nav');
themeSwitch($('#theme'));
let cleanup: (() => void) | void;
let seq = 0;

function buildNav() {
  mount(
    nav,
    SECTIONS.map((s) =>
      h(
        'a',
        { href: `#/${s.key}`, 'data-key': s.key },
        h('span', null, s.label),
        s.key === 'duplicates' ? h('span', { class: 'nav-count hidden', id: 'nav-flagged' }) : null,
      ),
    ),
    h('a', { href: '/help', class: 'nav-help', target: '_blank', rel: 'noopener' }, h('span', null, 'Help & guide ↗')),
  );
}

// ---------- "Send new emails" banner ----------
// New people and changed email addresses wait here until an admin sends them on; the mailer sheet
// then emails them on its next run. Shown above every page so nobody forgets.

const mailBar = $('#mail-bar');
// An SVG, not the ✉ character: fonts draw that one tiny or as an outline, especially in dark mode.
const ENVELOPE =
  '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/></svg>';
let mailSeq = 0;

async function refreshMail() {
  const n = ++mailSeq;
  let held: HeldMail;
  try {
    held = await api<HeldMail>('/api/admin/email/held');
  } catch {
    return; // keep what is shown; the next page change tries again
  }
  if (n !== mailSeq) return;
  mailBar.classList.toggle('hidden', held.count === 0);
  if (!held.count) return mailBar.replaceChildren();
  const shown = held.people.slice(0, 3).map((p) => `${p.name} (${p.why === 'new' ? 'new' : 'email changed'})`);
  const more = held.count - shown.length;
  const send = h('button', { class: 'btn btn-sm btn-primary', type: 'button' }, 'Send new emails');
  send.onclick = async () => {
    const who = held.count === 1 ? '1 person' : `${nf(held.count)} people`;
    const ok = await confirmDialog(
      `Send pass emails to ${who}?`,
      'The Conference Mailer sheet emails them on its next run, within about 10 minutes. People added or edited after this wait for the next Send.',
      'Send new emails',
    );
    if (!ok) return;
    await run(send, async () => {
      const r = await api<{ released: number }>('/api/admin/email/release', { body: {} });
      toast(r.released ? `${r.released === 1 ? '1 pass email' : `${nf(r.released)} pass emails`} sent to the mailer` : 'Nobody was waiting', 'ok');
      await refreshMail();
      // The Email page and the Registrants list show these counts too.
      if (/^#\/?(email|people)/.test(location.hash) || location.hash === '') void route();
    });
  };
  const envelope = h('span', { class: 'mb-icon', 'aria-hidden': 'true' });
  envelope.innerHTML = ENVELOPE;
  mailBar.replaceChildren(
    h(
      'span',
      { class: 'mb-text' },
      envelope,
      h('strong', null, `${held.count === 1 ? '1 person is' : `${nf(held.count)} people are`} waiting for their pass email`),
      h('span', { class: 'mb-names' }, `: ${shown.join(', ')}${more > 0 ? ` and ${nf(more)} more` : ''}. They are emailed only after you press Send.`),
    ),
    h('span', { class: 'mb-actions' }, h('a', { class: 'btn btn-sm', href: '#/people?status=held' }, 'Review'), send),
  );
}

async function route() {
  const n = ++seq;
  if (cleanup) cleanup();
  cleanup = undefined;

  const hash = location.hash.replace(/^#\/?/, '');
  const [path, qs = ''] = hash.split('?');
  const [key = 'overview', id] = path.split('/');
  const section = SECTIONS.find((s) => s.key === key) ?? SECTIONS[0];

  for (const a of nav.querySelectorAll('a')) {
    if (a.dataset.key === section.key) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  const label = section.key === 'people' && id ? 'Registrant' : section.label;
  document.title = `${label} · ${app.me?.eventName ?? 'Pravesh'}`;

  const root = h('div', { class: 'view' });
  main.replaceChildren(root);
  window.scrollTo(0, 0);
  const ctx: ViewCtx = { id: id ? decodeURIComponent(id) : undefined, params: new URLSearchParams(qs) };

  let view: View;
  if (section.lazy) {
    root.append(loading());
    try {
      view = await (section.view as Loader)();
    } catch (e) {
      if (n === seq) mount(root, failed(e, () => void route()));
      return;
    }
    if (n !== seq) return;
    root.replaceChildren();
  } else view = section.view as View;
  cleanup = view(root, ctx);
  void refreshMail();
}

async function start() {
  let me: Me;
  try {
    me = await api<Me>('/api/me');
  } catch (e) {
    mount(main, h('div', { class: 'view' }, failed(e, () => location.reload())));
    return;
  }
  if (me.role !== 'admin') {
    location.replace('/scan');
    return;
  }
  app.me = me;
  app.setEventName = (name: string) => {
    me.eventName = name;
    $('#event-name').textContent = name;
  };
  app.setFlagged = (count: number) => {
    const el = document.getElementById('nav-flagged');
    if (!el) return;
    el.textContent = String(count);
    el.classList.toggle('hidden', count === 0);
    el.setAttribute('aria-label', `${count} to review`);
  };
  app.refreshMail = () => void refreshMail();
  app.setEventName(me.eventName);
  $('#me').textContent = me.username;
  $('#logout').addEventListener('click', async (ev) => {
    const btn = ev.currentTarget as HTMLButtonElement;
    btn.disabled = true;
    try {
      await api('/api/logout', { method: 'POST', body: {}, noRedirect: true });
    } catch (e) {
      // Even if the server call fails, leave: the cookie expires on its own.
      console.warn(errMsg(e));
    }
    location.href = '/login';
  });
  buildNav();
  document.body.classList.remove('booting');
  addEventListener('hashchange', () => void route());
  // Another organiser may add or edit people meanwhile: look again when the tab comes back.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void refreshMail();
  });
  void route();
}

void start();

// Admin dashboard: shell, hash router and section loading.

import './base.css';
import './admin.css';
import { $, api, h, mount, themeSwitch } from './lib';
import type { Me } from '../shared/api';
import { app, errMsg, failed, loading, type View, type ViewCtx } from './admin/ui';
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
  { key: 'teams', label: 'Teams', view: () => import('./admin/teams').then((m) => m.teams), lazy: true },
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
  void route();
}

void start();

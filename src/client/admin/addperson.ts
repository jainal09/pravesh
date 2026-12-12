// Add a person by hand: someone registering at the counter, or missing from the sheet. They get a
// pass straight away and are marked "Added by hand" everywhere. The form asks for the sheet's own
// categories (Registration Type, Quiz Category, Batch), and the saved column mapping turns those
// into events exactly as an upload would.

import { ApiError, KINDS, KIND_BIT, KIND_LABEL, api, h, mount, regCode, toast, type Kind, tips } from '../lib';
import type { AddedPerson, ColumnMapping, PersonMatch, RegistrantFacets } from '../../shared/api';
import { cellFlag } from './mapping';
import { qrSvg } from './people';
import { app, copyWithToast, errMsg, loading, pageHead, run, type View } from './ui';

let seq = 0;

export const addPerson: View = (root) => {
  const body = h('div', { class: 'stack' }, loading());
  mount(
    root,
    h('p', null, h('a', { href: '#/people' }, '← Registrants')),
    pageHead('Add a person'),
    tips('add', [{ id: 'type', text: 'Pick the registration type and the events tick themselves', target: '.form-grid select' }], '/help#add'),
    h(
      'p',
      { class: 'lede' },
      'For someone who registers at the counter, or who is missing from the sheet. They get a pass straight away, and are marked “Added by hand” on the dashboard and in exports so you can tell them apart.',
    ),
    body,
  );
  void Promise.all([
    api<{ mapping: ColumnMapping | null }>('/api/admin/upload/mapping').then((r) => r.mapping).catch(() => null),
    api<RegistrantFacets>('/api/admin/registrants/facets').catch(() => ({ colleges: [], categories: [] }) as RegistrantFacets),
  ]).then(([mapping, facets]) => mount(body, form(mapping, facets)));
};

function form(mapping: ColumnMapping | null, facets: RegistrantFacets) {
  const id = `ap${++seq}`;
  const col = (k: 'name' | 'email' | 'phone' | 'institution', dflt: string) => mapping?.fields[k]?.column || dflt;
  const input = (label: string, attrs: Record<string, unknown>) => {
    const el = h('input', { type: 'text', autocomplete: 'off', ...attrs });
    return { el, field: h('div', { class: 'field' }, h('label', null, label, el)) };
  };
  const name = input('Name *', { required: true, maxlength: 200 });
  const email = input('Email', { type: 'email', maxlength: 254, placeholder: 'For the pass email. Leave empty if none.' });
  const phone = input('Phone', { type: 'tel', maxlength: 50 });
  const college = input('College', { list: `${id}-colleges`, maxlength: 200, placeholder: 'Type or pick' });
  const colleges = h('datalist', { id: `${id}-colleges` }, facets.colleges.map((c) => h('option', { value: c.value })));

  // The sheet's categories, so this person filters and reads like everyone else.
  const cats = facets.categories.map((c) => {
    const sel = h('select', null, h('option', { value: '' }, '–'), c.values.map((v) => h('option', { value: v.value }, v.value)));
    return { column: c.column, sel, field: h('div', { class: 'field' }, h('label', null, c.column, sel)) };
  });

  const boxes = KINDS.map((k) => {
    const box = h('input', { type: 'checkbox', value: k, checked: mapping?.fields[k]?.mode === 'all' });
    return { k, box, label: h('label', { class: 'check' }, box, ` ${KIND_LABEL[k]}`) };
  });
  /** The row as it would be in the sheet. */
  const raw = () => {
    const r: Record<string, string> = {};
    const put = (k: string, v: string) => (v ? (r[k] = v) : undefined);
    put(col('name', 'Name'), name.el.value.trim());
    put(col('email', 'Email'), email.el.value.trim());
    put(col('phone', 'Phone'), phone.el.value.trim());
    put(col('institution', 'College'), college.el.value.trim());
    for (const c of cats) put(c.column, c.sel.value);
    return r;
  };
  // Picking a registration type ticks its events, the same way the upload reads that column.
  const fromSheet = (k: Kind) => {
    const f = mapping?.fields[k];
    return f && f.column && cats.some((c) => c.column === f.column) ? f : null;
  };
  const sync = () => {
    const r = raw();
    for (const b of boxes) {
      const f = fromSheet(b.k);
      if (f) b.box.checked = cellFlag(r[f.column!] ?? '', f);
    }
  };
  for (const c of cats) c.sel.addEventListener('change', sync);

  const submit = h('button', { class: 'btn btn-primary', type: 'submit' }, 'Add and show the pass');
  const err = h('div', { class: 'form-error', role: 'alert' });
  const out = h('div');
  const el = h(
    'form',
    { class: 'panel panel-body stack', novalidate: true },
    h('div', { class: 'form-grid' }, name.field, email.field, phone.field, college.field, colleges, cats.map((c) => c.field)),
    h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Registered for *'), h('div', { class: 'checks' }, boxes.map((b) => b.label))),
    h('div', { class: 'row' }, submit),
    err,
    out,
  );

  const send = (confirm: boolean, btn: HTMLButtonElement) =>
    run(btn, async () => {
      err.textContent = '';
      const regs = boxes.reduce((m, b) => (b.box.checked ? m | KIND_BIT[b.k] : m), 0);
      if (!name.el.value.trim()) throw new Error('Give their name.');
      if (!regs) throw new Error('Pick at least one event.');
      try {
        const { person } = await api<{ person: AddedPerson }>('/api/admin/registrants', {
          body: {
            name: name.el.value, email: email.el.value, phone: phone.el.value, institution: college.el.value,
            regs, raw: raw(), confirm,
          },
        });
        toast(`${person.name} added`, 'ok');
        app.refreshMail();
        mount(el.parentElement!, added(person, () => mount(el.parentElement!, form(mapping, facets))));
      } catch (e) {
        if (e instanceof ApiError && e.status === 409) {
          const r = matchesOf(e);
          mount(out, lookAlikes(e.message, r, r.some((m) => m.why.startsWith('same name and email')) ? null : () => void send(true, submit)));
          return;
        }
        throw e;
      }
    }, err);
  el.addEventListener('submit', (ev) => {
    ev.preventDefault();
    void send(false, submit);
  });
  setTimeout(() => name.el.focus(), 0);
  return el;
}

/** The 409 answer lists the look-alikes. */
const matchesOf = (e: ApiError): PersonMatch[] => (Array.isArray(e.body?.matches) ? (e.body!.matches as PersonMatch[]) : []);

function lookAlikes(message: string, matches: PersonMatch[], addAnyway: (() => void) | null) {
  return h(
    'div',
    { class: 'notice notice-warn stack-tight' },
    h('div', null, h('strong', null, message)),
    matches.length
      ? h(
          'ul',
          { class: 'plain-list' },
          matches.map((m) =>
            h(
              'li',
              null,
              h('a', { href: `#/people/${m.id}`, target: '_blank', rel: 'noopener' }, m.name),
              h('span', { class: 'muted' }, ` (${regCode(m.id)}, ${[m.email, m.phone, m.institution].filter(Boolean).join(', ')}): ${m.why}`),
            ),
          ),
        )
      : null,
    addAnyway
      ? h('div', { class: 'row' }, h('button', { class: 'btn', type: 'button', onclick: addAnyway }, 'It’s a different person, add anyway'))
      : h('div', null, 'Open their page to show their pass.'),
  );
}

/** Done: the pass, ready to scan or to open on their phone. */
function added(p: AddedPerson, again: () => void) {
  const qr = h('div', { class: 'qr-box' }, loading());
  void qrSvg(p.passUrl).then((svg) => mount(qr, svg), (e) => mount(qr, h('p', { class: 'form-error' }, errMsg(e))));
  return h(
    'section',
    { class: 'panel panel-body stack added' },
    h('div', { class: 'notice notice-ok' }, h('strong', null, `✓ ${p.name} is registered`), `, code ${regCode(p.id)}, marked as added by hand.`),
    h(
      'div',
      { class: 'added-pass' },
      qr,
      h(
        'div',
        { class: 'stack-tight' },
        h('p', null, 'Let them scan this QR with their phone camera to open their pass, or scan it with the Scanner to check them in now.'),
        h('p', { class: 'muted' }, p.email ? `Their pass email to ${p.email} waits for Send new emails in the yellow bar at the top.` : 'No email given, so no pass email: they open the pass from this QR.'),
        h(
          'div',
          { class: 'row' },
          h('a', { class: 'btn', href: p.passUrl, target: '_blank', rel: 'noopener' }, 'Open pass ↗'),
          h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => copyWithToast(p.passUrl, 'Pass link copied') }, 'Copy link'),
          h('a', { class: 'btn btn-ghost', href: `#/people/${p.id}` }, 'Their page'),
        ),
        h('div', { class: 'row' }, h('button', { class: 'btn btn-primary', type: 'button', onclick: again }, 'Add another person')),
      ),
    ),
  );
}


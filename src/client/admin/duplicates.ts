// Duplicates: offline conflicts. The earliest check-in counts; later ones land here for review.

import { api, fmtDay, fmtTimeSec, h, mount, toast, utcToIst } from '../lib';
import type { CheckinRef, DuplicateItem } from '../../shared/api';
import { IST, app, failed, loading, pageHead, run, stamp, status, type View } from './ui';

export const duplicates: View = (root) => {
  let all: DuplicateItem[] = [];
  let showReviewed = false;
  const toggle = h('label', { class: 'check small' }, h('input', { type: 'checkbox', onchange: (ev: Event) => ((showReviewed = (ev.target as HTMLInputElement).checked), render()) }), ' Show reviewed');
  const body = h('div', { class: 'panel' }, loading());
  mount(
    root,
    pageHead('Duplicates', toggle),
    h('p', { class: 'lede' }, 'When two offline laptops check in the same person for the same window, the earliest check-in counts. The later ones are kept and listed here so someone can look at them.'),
    body,
  );

  async function load() {
    const r = await api<{ items: DuplicateItem[] }>('/api/admin/duplicates');
    all = r.items;
    app.setFlagged(all.filter((x) => !x.reviewedAt).length);
    render();
  }

  function render() {
    const items = all.filter((x) => showReviewed || !x.reviewedAt);
    if (!items.length) {
      mount(body, h('p', { class: 'panel-body muted' }, all.length ? 'All flagged duplicates have been reviewed.' : 'No flagged duplicates.'));
      return;
    }
    mount(
      body,
      h(
        'div',
        { class: 'table-wrap' },
        h(
          'table',
          { class: 'dupes stack-sm' },
          h('thead', null, h('tr', null, h('th', null, 'Person'), h('th', null, 'Window'), h('th', null, 'Counted check-in'), h('th', null, 'This check-in'), h('th', null, 'Status'))),
          h(
            'tbody',
            null,
            items.map((x) => {
              const btn = h('button', { class: 'btn btn-sm', type: 'button' }, 'Mark reviewed');
              btn.onclick = () =>
                void run(btn, async () => {
                  await api(`/api/admin/checkins/${encodeURIComponent(x.id)}/review`, { body: {} });
                  x.reviewedAt = Date.now();
                  app.setFlagged(all.filter((y) => !y.reviewedAt).length);
                  toast('Marked reviewed', 'ok');
                  render();
                });
              return h(
                'tr',
                null,
                h('td', null, h('a', { class: 'person-link', href: `#/people/${x.attendeeId}` }, x.name)),
                h('td', null, x.label),
                h('td', null, x.winner ? ref(x.winner) : h('span', { class: 'muted' }, 'Undone since')),
                h('td', null, ref(x)),
                h('td', null, x.reviewedAt ? status('ok', `Reviewed ${stamp(x.reviewedAt)}`, '✓') : btn),
              );
            }),
          ),
        ),
      ),
    );
  }

  const first = () => load().catch((e) => mount(body, failed(e, () => (mount(body, loading()), void first()))));
  void first();
  return undefined;
};

function ref(c: CheckinRef) {
  return h(
    'div',
    { class: 'ref' },
    h('div', { class: 'tnum' }, `${fmtDay(utcToIst(c.at).date)} · ${fmtTimeSec(c.at)}${IST}`),
    h('div', { class: 'small muted' }, c.source === 'manual' ? 'Manual laptop' : 'Scanner', ' · ', [c.device, c.by].filter(Boolean).join(' · ') || '–'),
  );
}

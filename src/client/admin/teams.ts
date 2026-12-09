// Teams: each quiz team and how many of its members have checked in at one window (usually the
// quiz registration), so the desk can see which teams are complete and chase the rest.

import { api, fmtTime, h, mount, type Kind, tips } from '../lib';
import type { Team } from '../../shared/api';
import { checkpoints, failed, loading, nf, pageHead, plural, type View } from './ui';

type Show = '' | 'missing' | 'none' | 'complete';

export const teams: View = (root, ctx) => {
  let q = ctx.params.get('q') ?? '';
  let at = ctx.params.get('at') ?? '';
  let show = (ctx.params.get('show') ?? '') as Show;
  let data: Team[] = [];

  const count = h('span', { class: 'muted small', 'aria-live': 'polite' });
  const search = h('input', { type: 'search', placeholder: 'Search team, college or name', value: q, 'aria-label': 'Search teams', autocomplete: 'off' });
  const windowSel = h('select', { id: 'teams-at', 'aria-label': 'Checked in at', title: 'Checked in at' });
  const showSel = h(
    'select',
    { 'aria-label': 'Show' },
    ([['', 'All teams'], ['missing', 'Teams with someone missing'], ['none', 'Nobody checked in yet'], ['complete', 'Whole team checked in']] as const).map(
      ([v, t]) => h('option', { value: v, selected: v === show }, t),
    ),
  );
  const figures = h('div');
  const box = h('section', { class: 'panel' }, loading());
  mount(
    root,
    pageHead('Teams', count),
    tips('teams', [{ id: 'window', text: 'Pick a window to see who of each team has checked in', target: '#teams-at' }], '/help#teams'),
    h('p', { class: 'lede' }, 'Quiz teams from the registration sheet, and who of each team has checked in at the window you pick, usually the quiz registration.'),
    h('div', { class: 'toolbar' }, h('div', { class: 'toolbar-search' }, search), windowSel, showSel),
    figures,
    box,
  );

  const sync = () => history.replaceState(null, '', `#/teams?${new URLSearchParams(Object.entries({ q, at, show }).filter(([, v]) => v))}`);
  let t = 0;
  search.addEventListener('input', () => {
    clearTimeout(t);
    t = window.setTimeout(() => {
      q = search.value.trim();
      sync();
      render();
    }, 200);
  });
  showSel.onchange = () => {
    show = showSel.value as Show;
    sync();
    render();
  };
  windowSel.onchange = () => {
    at = windowSel.value;
    sync();
    void load();
  };

  async function start() {
    try {
      const cps = await checkpoints();
      const day = new Map(cps.days.map((d) => [d.id, d.label]));
      // Default: the quiz registration (the first quiz window).
      if (!at) at = String(cps.checkpoints.find((c) => c.kind === ('quiz' as Kind))?.id ?? cps.checkpoints[0]?.id ?? '');
      mount(
        windowSel,
        cps.checkpoints.length ? null : h('option', { value: '' }, 'No windows yet'),
        cps.checkpoints.map((c) => h('option', { value: String(c.id), selected: String(c.id) === at }, `Checked in at ${day.get(c.dayId) ?? ''}: ${c.label}`)),
      );
      await load();
    } catch (e) {
      mount(box, h('div', { class: 'panel-body' }, failed(e, () => void start())));
    }
  }

  async function load() {
    try {
      data = (await api<{ teams: Team[] }>(`/api/admin/teams?at=${encodeURIComponent(at)}`)).teams;
      render();
    } catch (e) {
      mount(box, h('div', { class: 'panel-body' }, failed(e, () => void load())));
    }
  }

  function render() {
    const inCount = (tm: Team) => tm.members.filter((m) => m.at).length;
    const complete = data.filter((tm) => inCount(tm) === tm.members.length).length;
    const none = data.filter((tm) => inCount(tm) === 0).length;
    const fig = (n: number, label: string, set: Show) =>
      h('button', { type: 'button', class: `fig fig-btn${show === set ? ' is-on' : ''}`, onclick: () => ((showSel.value = set), showSel.onchange!(new Event('change'))) },
        h('div', { class: 'fig-n digits' }, nf(n)), h('div', { class: 'fig-l' }, label));
    mount(
      figures,
      data.length
        ? h('section', { class: 'panel figures-panel' },
            h('div', { class: 'figures' }, fig(data.length, 'Teams', ''), fig(complete, 'Whole team in', 'complete'), fig(data.length - complete - none, 'Someone missing', 'missing'), fig(none, 'Nobody in yet', 'none')))
        : null,
    );
    const words = q.toLowerCase();
    const list = data.filter((tm) => {
      const n = inCount(tm);
      if (show === 'complete' && n !== tm.members.length) return false;
      if (show === 'none' && n !== 0) return false;
      if (show === 'missing' && (n === 0 || n === tm.members.length)) return false;
      return !words || [tm.team, tm.college ?? '', tm.category ?? '', ...tm.members.map((m) => m.name)].join(' ').toLowerCase().includes(words);
    });
    count.textContent = data.length ? `${nf(list.length)} of ${plural(data.length, 'team')}` : '';
    if (!data.length) {
      mount(box, h('p', { class: 'panel-body muted' }, 'No teams yet. On Import, set Team to “Every 3 quiz rows, in sheet order” (or the sheet’s Team column) and upload the sheet again.'));
      return;
    }
    if (!list.length) {
      mount(box, h('p', { class: 'panel-body muted' }, 'No team matches.'));
      return;
    }
    mount(
      box,
      h(
        'div',
        { class: 'table-wrap' },
        h(
          'table',
          { class: 'teams stack-sm' },
          h('thead', null, h('tr', null, h('th', null, 'Team'), h('th', null, 'College'), h('th', null, 'Members'), h('th', { class: 'num' }, 'Checked in'))),
          h(
            'tbody',
            null,
            list.map((tm) => {
              const n = inCount(tm);
              const tone = n === tm.members.length ? 'ok' : n === 0 ? 'muted' : 'warn';
              return h(
                'tr',
                null,
                h('td', { class: 'nowrap' }, h('strong', null, tm.team), tm.category ? h('div', { class: 'small muted' }, tm.category) : null),
                h('td', { class: 'small' }, tm.college ?? ''),
                h(
                  'td',
                  null,
                  h('ul', { class: 'members' }, tm.members.map((m) =>
                    h('li', { class: m.at ? 'm-in' : 'm-out' },
                      h('span', { class: 'm-mark', 'aria-hidden': 'true' }, m.at ? '✓' : '–'),
                      h('a', { href: `#/people/${m.id}` }, m.name),
                      m.at ? h('span', { class: 'muted small num' }, ` ${fmtTime(m.at)}`) : h('span', { class: 'sr-only' }, ' not checked in'),
                    ))),
                ),
                h('td', { class: `num team-n team-${tone}` }, `${n} of ${tm.members.length}`),
              );
            }),
          ),
        ),
      ),
    );
  }

  void start();
};

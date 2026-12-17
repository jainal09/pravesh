// Overview: totals, registrations per event, per-window progress, recent check-ins, usage.

import { KINDS, KIND_LABEL, api, fmtDay, fmtTime, h, mount, todayIst, type Kind, tips } from '../lib';
import type { Day, RecentCheckin, Stats, Usage, WindowStat } from '../../shared/api';
import { IST, app, bar, bullet, checkpoints, clock, failed, loading, nf, pageHead, pct, run, when, type View } from './ui';
import { dayOf, eventDays, perDay } from './perday';

const POLL_MS = 60_000;
const DAILY_LIMIT = 100_000;

export const overview: View = (root) => {
  let days = new Map<number, Day>();
  let lastLoad = 0;
  let loaded = false;
  const updated = h('span', { class: 'small muted', 'aria-live': 'polite' });
  const refresh = h('button', { class: 'btn btn-sm', type: 'button', onclick: () => run(refresh, load) }, 'Refresh');
  const body = h('div', { class: 'stack' }, loading());
  mount(
    root,
    pageHead('Overview', updated, refresh),
    tips('overview', [
      { id: 'guide', text: 'New here? Start with the guide', href: '/help' },
      { id: 'windows', text: 'Set the event days and counter times', href: '#/windows' },
    ], '/help#organisers'),
    body,
  );

  async function load() {
    const [stats, cps] = await Promise.all([
      api<Stats>('/api/admin/stats'),
      days.size ? null : checkpoints().catch(() => null),
    ]);
    if (cps) days = new Map(cps.days.map((d) => [d.id, d]));
    lastLoad = Date.now();
    loaded = true;
    updated.textContent = `Updated ${clock(stats.now)}`;
    app.setFlagged(stats.flagged);
    mount(body, render(stats, days));
  }

  const first = () => load().catch((e) => mount(body, failed(e, () => (mount(body, loading()), first()))));
  void first();

  // Slow poll, only while the tab is visible.
  const quiet = () => {
    if (document.visibilityState !== 'visible' || Date.now() - lastLoad < POLL_MS - 5_000) return;
    load().catch(() => {
      if (loaded) updated.textContent = 'Update failed, retrying in a minute';
    });
  };
  const timer = setInterval(quiet, POLL_MS);
  document.addEventListener('visibilitychange', quiet);
  return () => {
    clearInterval(timer);
    document.removeEventListener('visibilitychange', quiet);
  };
};

function render(s: Stats, days: Map<number, Day>) {
  return [
    totals(s, days),
    notices(s, days),
    h(
      'div',
      { class: 'ov-grid' },
      h(
        'div',
        { class: 'ov-main' },
        h('section', { class: 'panel' }, h('div', { class: 'panel-head' }, h('h2', null, 'Windows'), h('span', { class: 'spacer' }), h('a', { class: 'small', href: '#/windows' }, 'Edit windows')), windowsTable(s, days)),
        usage(s.usage),
      ),
      recent(s.recent, s.now),
    ),
  ];
}

function fig(n: number | string, label: string, sub?: Node | string | null) {
  return h('div', { class: 'fig' }, h('div', { class: 'fig-n digits' }, typeof n === 'number' ? nf(n) : n), h('div', { class: 'fig-l' }, label), sub ? h('div', { class: 'fig-sub' }, sub) : null);
}

function totals(s: Stats, days: Map<number, Day>) {
  const notEmailed = s.total - s.emailed;
  const never = Math.max(0, s.total - s.checkedInPeople);
  return h(
    'section',
    { class: 'panel figures-panel' },
    h(
      'div',
      { class: 'figures' },
      fig(
        s.total,
        'Registered',
        s.byHand || s.cancelled
          ? h(
              'span',
              null,
              s.byHand ? h('a', { href: '#/people?source=hand' }, `${nf(s.byHand)} added by hand`) : null,
              s.byHand && s.cancelled ? ', ' : null,
              s.cancelled ? h('a', { href: '#/people?status=cancelled' }, `${nf(s.cancelled)} cancelled, not counted`) : null,
            )
          : null,
      ),
      fig(s.emailed, 'Emailed', notEmailed > 0 ? h('a', { href: '#/email' }, `${nf(notEmailed)} not yet`) : s.total ? 'Everyone' : null),
      fig(s.checkedInPeople, 'Checked in at least once', s.total ? `${pct(s.checkedInPeople, s.total)}% of registered` : null),
      fig(never, 'Never checked in'),
      fig(
        s.flagged,
        'Flagged duplicates',
        s.flagged ? h('a', { href: '#/duplicates' }, 'Review') : 'None to review',
      ),
    ),
    h(
      'div',
      { class: 'figures figures-sub' },
      h('div', { class: 'fig-caption' }, 'Registered per event'),
      KINDS.map((k) =>
        h(
          'div',
          { class: `fig fig-sm k-${k}` },
          h('div', { class: 'fig-l' }, bullet(k), KIND_LABEL[k]),
          h('div', { class: `fig-n digits${s.total && !(s.registered?.[k] ?? 0) ? ' warn-text' : ''}` }, nf(s.registered?.[k] ?? 0)),
          s.total ? eventLine(s, k, days) : null,
        ),
      ),
    ),
  );
}

/**
 * Under each event's count: how many are expected each day when that differs by day
 * ("Conference day: 327, Quiz day: 186"), otherwise which days it runs ("Conference day").
 */
function eventLine(s: Stats, k: Kind, days: Map<number, Day>) {
  const expected = perDay(s, k, days);
  if (expected) return h('div', { class: 'fig-days', title: 'Expected at this counter each day' }, expected);
  const on = eventDays(s, k, days);
  if (on.length) return h('div', { class: 'fig-sub' }, on.join(', '));
  return s.windows.length ? h('div', { class: 'fig-sub' }, h('a', { href: '#/windows' }, 'No window yet')) : null;
}


function notices(s: Stats, days: Map<number, Day>) {
  const out: Node[] = [];
  if (!s.total) {
    out.push(h('div', { class: 'notice notice-warn' }, 'No registrations yet. ', h('a', { href: '#/import' }, 'Import the registration sheet'), '.'));
  }
  if (!s.windows.length) {
    out.push(h('div', { class: 'notice notice-warn' }, 'No check-in windows yet. ', h('a', { href: '#/windows' }, 'Add the event days and windows'), '.'));
  }
  if (s.total) {
    // Group "nobody registered" by kind and label so three days of lunch give one line.
    const groups = new Map<string, { kind: Kind; label: string; days: string[] }>();
    for (const w of s.windows) {
      if (w.eligible > 0) continue;
      const key = `${w.kind}|${w.label}`;
      const g = groups.get(key) ?? { kind: w.kind, label: w.label, days: [] };
      g.days.push(dayOf(w, days));
      groups.set(key, g);
    }
    if (groups.size) {
      out.push(
        h(
          'div',
          { class: 'notice notice-warn', role: 'status' },
          [...groups.values()].map((g) =>
            h('div', null, h('strong', null, `Nobody is registered for ${g.label} on ${g.days.join(', ')}.`), ` Check the ${KIND_LABEL[g.kind].toLowerCase()} column mapping on `, h('a', { href: '#/import' }, 'Import'), '.'),
          ),
        ),
      );
    }
  }
  return out.length ? h('div', { class: 'notices' }, out) : null;
}

function windowsTable(s: Stats, days: Map<number, Day>) {
  if (!s.windows.length) return h('p', { class: 'panel-body muted' }, 'No windows yet.');
  const today = todayIst(s.now);
  const byDay = new Map<number, WindowStat[]>();
  for (const w of s.windows) byDay.set(w.dayId, [...(byDay.get(w.dayId) ?? []), w]);
  const order = [...byDay.values()]
    // Each day's windows come in the organisers' order (Windows page).
    .sort((a, b) => (a[0].date === today ? -1 : b[0].date === today ? 1 : a[0].date.localeCompare(b[0].date)));

  const rows: Node[] = [];
  for (const ws of order) {
    const w0 = ws[0];
    const d = days.get(w0.dayId);
    const isToday = w0.date === today;
    rows.push(
      h(
        'tr',
        { class: 'day-row' },
        h(
          'th',
          { colspan: 5, scope: 'colgroup' },
          h('span', { class: 'day-name' }, d ? d.label : fmtDay(w0.date)),
          d ? h('span', { class: 'day-date' }, fmtDay(w0.date)) : null,
          isToday ? h('span', { class: 'today' }, 'Today') : null,
        ),
      ),
    );
    for (const w of ws) {
      const open = w.start <= s.now && s.now < w.end;
      const past = s.now >= w.end;
      const p = pct(w.ok, w.eligible);
      rows.push(
        h(
          'tr',
          { class: `k-${w.kind}${open ? ' is-open' : past ? ' is-past' : ''}` },
          h(
            'td',
            null,
            h(
              'div',
              { class: 'w-label' },
              bullet(w.kind),
              h('span', { class: 'w-name' }, w.label),
              h('span', { class: 'w-time-sub muted' }, `${fmtTime(w.start)}–${fmtTime(w.end)}${IST}`),
              open ? h('span', { class: 'open-tag' }, 'Open now') : null,
              w.everyone ? h('span', { class: 'chip chip-sm', title: 'Anyone with a valid pass can check in' }, 'Everyone') : null,
            ),
          ),
          h('td', { class: 'num muted w-time' }, `${fmtTime(w.start)}–${fmtTime(w.end)}${IST}`),
          h('td', { class: 'num w-count' }, h('strong', { class: 'digits' }, nf(w.ok)), h('span', { class: w.eligible || w.everyone || !s.total ? 'muted' : 'warn-text' }, ` of ${nf(w.eligible)}`)),
          h('td', { class: 'w-bar' }, bar(w.ok, w.eligible)),
          h('td', { class: 'num w-pct' }, w.eligible ? `${p}%` : '–'),
        ),
      );
    }
  }
  return h(
    'div',
    { class: 'table-wrap' },
    h(
      'table',
      { class: 'wtable' },
      h('thead', null, h('tr', null, h('th', null, 'Window'), h('th', { class: 'num' }, 'Time'), h('th', { class: 'num' }, 'Checked in'), h('th', null, h('span', { class: 'sr-only' }, 'Progress')), h('th', { class: 'num' }, '%'))),
      h('tbody', null, rows),
    ),
  );
}

const via = (r: RecentCheckin) => `${r.source === 'manual' ? 'manual check-in' : 'scanner'} ${r.by}`;

function recent(list: RecentCheckin[], now: number) {
  return h(
    'section',
    { class: 'panel' },
    h('div', { class: 'panel-head' }, h('h2', null, 'Just checked in')),
    list.length
      ? h(
          'div',
          { class: 'table-wrap' },
          h(
            'table',
            { class: 'recent' },
            h('tbody', null, list.map((r) =>
              h(
                'tr',
                null,
                h('td', { class: 'r-bul' }, r.kind ? bullet(r.kind) : null),
                h(
                  'td',
                  { class: 'r-name' },
                  h('a', { class: 'person-link', href: `#/people/${r.attendeeId}` }, r.name),
                  r.test ? [' ', h('span', { class: 'chip chip-sm', title: 'A test pass. Not counted.' }, 'Test')] : null,
                  h('div', { class: 'r-sub small muted' }, `${r.label}, ${via(r)}`),
                ),
                h('td', { class: 'num muted r-time', title: when(r.time, now) }, fmtTime(r.time) + IST),
              ),
            )),
          ),
        )
      : h('p', { class: 'panel-body muted' }, 'No check-ins yet.'),
  );
}

function usage(u: Usage) {
  const p = pct(u.req, DAILY_LIMIT);
  const tone = p >= 80 ? 'bar-err' : p >= 60 ? 'bar-warn' : '';
  return h(
    'section',
    { class: 'panel' },
    h('div', { class: 'panel-head' }, h('h2', null, 'Usage today'), h('span', { class: 'spacer' }), p >= 80 ? h('span', { class: 'chip chip-err' }, '! Near the daily limit') : null),
    h(
      'div',
      { class: 'panel-body usage' },
      h('div', { class: 'usage-total' }, h('span', { class: 'num usage-n' }, nf(u.req)), h('span', { class: 'muted' }, ` of ${nf(DAILY_LIMIT)} requests allowed per day (${p}%)`)),
      bar(u.req, DAILY_LIMIT, tone),
      h(
        'dl',
        { class: 'usage-list' },
        // Every request counts once, so these add up to the total.
        ([
          ['Passes opened', u.pass, 'Someone opened their pass link'],
          ['Open passes checking for scans', u.poll, 'A pass left open on a phone asks about every 20 seconds (for up to 30 minutes) whether it was just scanned, to show the result'],
          ['QR scans', u.scan, 'Scans at the counters'],
          ['Help desk syncs', u.sync, 'Manual check-in laptops and phones sending check-ins and fetching changes'],
          ['Dashboard', u.dash, 'Organisers using these dashboard pages'],
          ['Pass email sheet', u.mail, 'The Conference Mailer sheet checking who to email'],
          ['Everything else', Math.max(u.req - u.pass - u.poll - u.scan - u.sync - u.dash - u.mail, 0), 'Logins, the scanner loading its window list, and pages being opened'],
        ] as [string, number, string][]).map(([k, v, why]) => h('div', { title: why }, h('dt', null, k, h('span', { class: 'usage-why' }, why)), h('dd', { class: 'num' }, nf(v)))),
      ),
      h('p', { class: 'small muted' }, 'The free plan allows this many every day; the count starts again at 05:30 IST. Page files like the logo do not count. Approximate.'),
      h('p', { class: 'small' }, h('strong', null, 'If the limit is hit: '), 'switch to Workers Paid ($5 a month) in the Cloudflare dashboard. The limit lifts within minutes.'),
    ),
  );
}

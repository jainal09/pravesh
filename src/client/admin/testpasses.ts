// Test passes: practice people for showing the scanner, the help desk and the pass, and for
// training volunteers. They work like real passes but are left out of every count, email and export.

import { KINDS, KIND_BIT, KIND_LABEL, api, fmtDay, fmtTime, h, isMeal, mount, toast, tips, utcToIst } from '../lib';
import type { TestPerson } from '../../shared/api';
import { checkinTags, qrSvg } from './people';
import { IST, checkpoints, confirmDialog, copyWithToast, dropCheckpointCache, errMsg, failed, kindChips, loading, nf, openDialog, pageHead, run, type View } from './ui';

const ALL = KINDS.reduce((m, k) => m | KIND_BIT[k], 0);
const MEALS = KIND_BIT.breakfast | KIND_BIT.lunch | KIND_BIT.high_tea;
/** The two registrations in the QUIZCON sheet. */
const USUAL = [
  { name: 'Test: Quiz + Conference', regs: ALL },
  { name: 'Test: Only Conference', regs: KIND_BIT.conference | MEALS },
];

export const testPasses: View = (root) => {
  const listBox = h('div', null, loading());
  const resetAll = h('button', { class: 'btn btn-sm', type: 'button' }, 'Reset all');

  // ---------- Add ----------
  const name = h('input', { type: 'text', placeholder: 'Test: Quiz + Conference', 'aria-label': 'Name', autocomplete: 'off', maxlength: 80 });
  const boxes = KINDS.map((k) => {
    const box = h('input', { type: 'checkbox', value: k, checked: true });
    return { k, box, label: h('label', { class: 'check' }, box, ` ${KIND_LABEL[k]}`) };
  });
  const addBtn = h('button', { class: 'btn btn-primary', type: 'submit' }, 'Add test pass');
  const addErr = h('p', { class: 'form-error', role: 'alert' });
  const addForm = h(
    'form',
    {
      class: 'panel panel-body inline-form',
      onsubmit: (ev: Event) => {
        ev.preventDefault();
        const regs = boxes.reduce((m, b) => (b.box.checked ? m | KIND_BIT[b.k] : m), 0);
        const label = name.value.trim() || name.placeholder;
        void run(
          addBtn,
          async () => {
            if (!regs) throw new Error('Pick at least one event.');
            await api('/api/admin/test-people', { body: { name: label, regs } });
            toast(`${label} added`, 'ok');
            name.value = '';
            await load();
          },
          addErr,
        );
      },
    },
    h('h2', { class: 'form-title' }, 'Add a test pass'),
    h('div', { class: 'field field-grow' }, h('label', null, 'Name', name)),
    h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Registered for'), h('div', { class: 'checks' }, boxes.map((b) => b.label))),
    h('div', { class: 'field field-btn' }, addBtn),
    addErr,
  );

  mount(
    root,
    pageHead('Test passes', resetAll),
    tips('test', [{ id: 'qr', text: 'Show QR, then scan it with the Scanner to practise', target: 'table.tests button' }], '/help#practice'),
    h(
      'p',
      { class: 'lede' },
      'Practice passes for showing how check-in works and for training volunteers. They scan, check in and get turned away exactly like real passes, but they are left out of every number on the dashboard, the pass emails, the exports and the registration sheet. Reset clears what they did.',
    ),
    h('section', { class: 'panel' }, listBox),
    practiceClock(),
    addForm,
    howTo(),
  );

  resetAll.onclick = async () => {
    if (!(await confirmDialog('Reset all test passes?', 'Their check-ins and turned-away scans are cleared, so you can start the demo again. Real people are not touched.', 'Reset all'))) return;
    await run(resetAll, async () => {
      const r = await api<{ reset: number }>('/api/admin/test-people/reset', { body: {} });
      toast(`${nf(r.reset)} test pass${r.reset === 1 ? '' : 'es'} reset`, 'ok');
      await load();
    });
  };

  async function load() {
    try {
      const { people } = await api<{ people: TestPerson[] }>('/api/admin/test-people');
      render(people);
    } catch (e) {
      mount(listBox, h('div', { class: 'panel-body' }, failed(e, () => void load())));
    }
  }

  function render(people: TestPerson[]) {
    resetAll.disabled = !people.length;
    if (!people.length) {
      const usual = h('button', { class: 'btn btn-primary', type: 'button' }, 'Add the two usual test passes');
      usual.onclick = () =>
        void run(usual, async () => {
          for (const p of USUAL) await api('/api/admin/test-people', { body: p });
          toast('Two test passes added', 'ok');
          await load();
        });
      mount(
        listBox,
        h(
          'div',
          { class: 'panel-body stack' },
          h('p', null, 'No test passes yet. Start with one for each registration in the sheet: Quiz + Conference, and Only Conference.'),
          h('div', { class: 'row' }, usual),
        ),
      );
      return;
    }
    mount(
      listBox,
      h(
        'div',
        { class: 'table-wrap' },
        h(
          'table',
          { class: 'stack-sm tests' },
          h(
            'thead',
            null,
            h('tr', null, h('th', null, 'Test pass'), h('th', null, 'Registered for'), h('th', null, 'Checked in'), h('th', { class: 'num' }, 'Turned away'), h('th', null, h('span', { class: 'sr-only' }, 'Actions'))),
          ),
          h('tbody', null, people.map(row)),
        ),
      ),
    );
  }

  function row(p: TestPerson) {
    const qr = h('button', { class: 'btn btn-sm', type: 'button' }, 'Show QR');
    qr.onclick = () => void showQr(p);
    const reset = h('button', { class: 'btn btn-sm', type: 'button', disabled: !p.checkins.length && !p.attempts }, 'Reset');
    reset.onclick = () =>
      void run(reset, async () => {
        await api('/api/admin/test-people/reset', { body: { id: p.id } });
        toast(`${p.name} reset`, 'ok');
        await load();
      });
    const del = h('button', { class: 'btn btn-sm btn-ghost btn-danger', type: 'button', 'aria-label': `Delete ${p.name}` }, 'Delete');
    del.onclick = async () => {
      if (!(await confirmDialog(`Delete ${p.name}?`, 'The pass link stops working, and its check-ins are removed.', 'Delete', true))) return;
      await run(del, async () => {
        await api(`/api/admin/test-people/${p.id}`, { method: 'DELETE' });
        toast(`${p.name} deleted`, 'ok');
        await load();
      });
    };
    return h(
      'tr',
      null,
      h('td', null, h('a', { href: `#/people/${p.id}` }, p.name)),
      h('td', null, kindChips(p.regs)),
      h('td', null, checkinTags(p.checkins)),
      h('td', { class: 'num' }, p.attempts ? nf(p.attempts) : h('span', { class: 'muted' }, '0')),
      h(
        'td',
        { class: 'row-actions' },
        qr,
        h('a', { class: 'btn btn-sm', href: p.passUrl, target: '_blank', rel: 'noopener' }, 'Open pass ↗'),
        h('button', { class: 'btn btn-sm btn-ghost', type: 'button', onclick: () => copyWithToast(p.passUrl, 'Pass link copied') }, 'Copy link'),
        reset,
        del,
      ),
    );
  }

  void load();
};

/** The QR on the laptop screen: point the scanner at it, or open the pass on a phone with its camera. */
async function showQr(p: TestPerson) {
  const box = h('div', { class: 'qr-box' }, loading());
  void qrSvg(p.passUrl).then(
    (svg) => mount(box, svg),
    () => mount(box, h('p', { class: 'form-error' }, 'Could not draw the QR code. Use the pass link instead.')),
  );
  await openDialog({
    title: p.name,
    body: [box, h('p', { class: 'small muted center' }, 'Scan it with the Scanner, or with a phone camera to open the pass.')],
  });
}

function howTo() {
  const meal = KINDS.filter(isMeal).map((k) => KIND_LABEL[k].toLowerCase()).join(', ');
  return h(
    'section',
    { class: 'panel panel-body' },
    h('h2', { class: 'form-title' }, 'Showing it to the team'),
    h(
      'ol',
      { class: 'steps' },
      h('li', null, 'Set the practice clock to the counter you want to try, unless it is open for real right now.'),
      h('li', null, 'Open a test pass on a phone: Show QR, then point the phone camera at it. That is the attendee’s pass.'),
      h('li', null, 'On a second phone, open the Scanner and pick a counter. Scan the pass: the screen turns green and the pass updates by itself.'),
      h('li', null, 'Scan it again at the same counter: red, already checked in, with the time.'),
      h('li', null, `With the clock on a quiz-day meal (${meal}), scan “Only Conference”: red, the meal is for quiz participants.`),
      h('li', null, 'Scan at a counter that is not open at the practice time: amber, not open now.'),
      h('li', null, 'On a laptop, open Manual check-in and search “Test”. It works with the network off too.'),
      h('li', null, 'Watch Overview: the check-ins appear under Just checked in, marked Test, and the numbers do not change.'),
      h('li', null, 'When you are done, press Reset and turn the practice clock off.'),
    ),
  );
}

/**
 * The practice clock: test passes follow the real counter times, like real passes. To try a counter
 * that is not open today, pick it: until turned off, test passes (only they) are checked as if it
 * were that time. The Scanner and Manual check-in show a strip while it is on.
 */
function practiceClock() {
  // On/off, and which window it pretends to be in. It also turns itself off at midnight.
  const on = h('input', { type: 'checkbox', role: 'switch', 'aria-label': 'Practice clock', disabled: true });
  const sel = h('select', { 'aria-label': 'Window to practise', disabled: true }, h('option', { value: '' }, 'Loading…'));
  const state = h('p', { class: 'small muted' });
  const box = h(
    'section',
    { class: 'panel panel-body stack-tight', id: 'practice-clock' },
    h('h2', { class: 'form-title' }, 'Practice clock'),
    h('p', { class: 'small' }, 'Test passes follow the real counter times, just like real passes. To practise a counter that is not open right now, turn this on and pick it: test passes (only they) are then checked as if it were that time. Real passes always use the real time. It turns itself off at midnight.'),
    h('div', { class: 'row' }, h('label', { class: 'switch' }, on, h('span', { class: 'switch-track', 'aria-hidden': 'true' }), h('span', { class: 'switch-text' }, 'Off')), sel),
    state,
  );
  let current: number | null = null;
  const show = (at: number | null) => {
    current = at;
    on.checked = !!at;
    sel.disabled = !at;
    (box.querySelector('.switch-text') as HTMLElement).textContent = at ? 'On' : 'Off';
    state.textContent = at
      ? `On: test passes are checked as if it were ${fmtDay(utcToIst(at).date)}, ${fmtTime(at)}${IST}. The Scanner and Manual check-in show this, with a button to turn it off. Turns itself off at midnight.`
      : 'Off: test passes use the real time, like real passes.';
  };
  const mid = (c: { start: number; end: number }) => Math.round((c.start + c.end) / 2 / 60_000) * 60_000;
  let windows: { id: number; start: number; end: number }[] = [];
  const save = async (w: { id: number; start: number; end: number } | undefined) => {
    const at = w ? mid(w) : null;
    on.disabled = sel.disabled = true;
    try {
      await api('/api/admin/practice', { method: 'PUT', body: { at, cp: w?.id ?? null } });
      dropCheckpointCache();
      show(at);
      toast(at ? 'Practice clock on' : 'Practice clock off', 'ok');
    } catch (e) {
      toast(errMsg(e), 'error');
      show(current); // back to how it was
    } finally {
      on.disabled = false;
      sel.disabled = !on.checked;
    }
  };
  void checkpoints(true)
    .then((r) => {
      windows = r.checkpoints;
      if (!windows.length) {
        mount(sel, h('option', { value: '' }, 'Add windows first'));
        show(null);
        return;
      }
      const day = new Map(r.days.map((d) => [d.id, d.label]));
      // The window it was set to; for a clock set before windows were remembered, the first at that time.
      const chosen = r.practiceAt
        ? r.checkpoints.find((c) => c.id === r.practiceCp) ?? r.checkpoints.find((c) => mid(c) === r.practiceAt)
        : undefined;
      mount(
        sel,
        // The middle of each window, so a test pass lands well inside it.
        r.checkpoints.map((c) => h('option', { value: String(c.id), selected: c === chosen }, `During ${day.get(c.dayId) ?? ''}: ${c.label} (${fmtTime(mid(c))}${IST})`)),
      );
      on.disabled = false;
      show(r.practiceAt);
    })
    .catch(() => mount(sel, h('option', { value: '' }, 'Could not load the windows')));
  const picked = () => windows.find((c) => String(c.id) === sel.value);
  on.onchange = () => void save(on.checked ? picked() ?? windows[0] : undefined);
  sel.onchange = () => {
    if (on.checked) void save(picked());
  };
  return box;
}

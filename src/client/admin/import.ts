// Import: pick the registration file, map columns, preview, then add new people and update changed ones.
// The file is parsed in the browser; SheetJS loads only when a file is picked.
// The same file is uploaded again and again as registrations come in, so every upload is a sync.

import { KINDS, KIND_LABEL, api, h, mount, regCode, toast, tips } from '../lib';
import type { ColumnMapping, FieldKey, PersonRow, UploadDetail, UploadLog, UploadReport } from '../../shared/api';
import {
  FIELD_KEYS,
  FIELD_LABEL,
  checkRows,
  isRegField,
  kindCounts,
  mappingReady,
  plan,
  readWorkbook,
  toReport,
  reconcile,
  summaryParts,
  toImportRow,
  type Checked,
  type Sheet,
} from './mapping';
import { app, bar, errMsg, failed, loading, nf, pageHead, plural, run, stamp, type View, type ViewCtx } from './ui';

const CHUNK = 100;
const MAX_BYTES = 15 * 1024 * 1024;
const LIST_LIMIT = 100;
/** Column choice for an event everyone in the file is registered for. */
const ALL = '\u0000all';

interface Controls {
  col: HTMLSelectElement;
  mode?: HTMLSelectElement;
  match?: HTMLInputElement;
  result: HTMLElement;
}

export const importView = ((root: HTMLElement, ctx: ViewCtx) => {
  if (ctx.id) return savedUpload(root, Number(ctx.id));
  let sheet: Sheet | null = null;
  let filename = '';
  let mapping: ColumnMapping | null = null;
  let checked: Checked | null = null;
  let people: PersonRow[] | null = null; // everyone already imported
  let peopleErr: unknown = null;
  let fetching = false;
  let importing = false;
  let lastResult: Node | null = null;
  let saved: ColumnMapping | null = null; // the column choices of the last upload
  const controls = new Map<FieldKey, Controls>();

  const savedMapping = api<{ mapping: ColumnMapping | null }>('/api/admin/upload/mapping')
    .then((r) => r.mapping)
    .catch(() => null);

  // ---------- Step 1: file ----------
  const input = h('input', { type: 'file', accept: '.xlsx,.xls,.csv', class: 'sr-only', tabindex: -1, 'aria-hidden': 'true' });
  const chooseBtn = h('button', { class: 'btn btn-primary', type: 'button', onclick: () => input.click() }, 'Choose file');
  const fileInfo = h('span', { class: 'muted small' }, '.xlsx, .xls or .csv, or drop it here');
  const sheetsInfo = h('p', { class: 'small muted hidden' });
  const fileErr = h('p', { class: 'form-error', role: 'alert' });
  const fileCheck = h('div', { class: 'notice file-check hidden', role: 'status', 'aria-live': 'polite' });
  const step1 = h(
    'section',
    { class: 'panel drop' },
    h('div', { class: 'panel-head' }, h('h2', null, '1. Choose the file')),
    h(
      'div',
      { class: 'panel-body' },
      h(
        'p',
        null,
        'Upload the whole registration file every time, with all its sheets. New people are added, and people whose row changed are updated. Nobody is removed.',
      ),
      h(
        'p',
        { class: 'small muted' },
        'Picking a file only checks it: Pravesh reads it and shows what it would do. Nothing changes until you press the import button in step 3.',
      ),
      h('div', { class: 'row' }, chooseBtn, fileInfo, input),
      sheetsInfo,
      fileErr,
      fileCheck,
    ),
  );
  input.addEventListener('change', () => {
    const f = input.files?.[0];
    input.value = '';
    if (f) void pick(f);
  });
  step1.addEventListener('dragover', (ev) => {
    ev.preventDefault();
    step1.classList.add('is-over');
  });
  step1.addEventListener('dragleave', () => step1.classList.remove('is-over'));
  step1.addEventListener('drop', (ev) => {
    ev.preventDefault();
    step1.classList.remove('is-over');
    const f = ev.dataTransfer?.files?.[0];
    if (f) void pick(f);
  });

  const step2 = h('section', { class: 'panel hidden' });
  const step3 = h('section', { class: 'panel hidden' });
  const logBox = h('div', null, loading());

  mount(
    root,
    pageHead('Import registrations'),
    tips('import', [
      { id: 'whole', text: 'Upload the whole Excel every time; nobody is ever removed' },
      { id: 'check', text: 'Before importing, open the lists under step 3 and check them' },
    ], '/help#import'),
    step1,
    step2,
    step3,
    h('section', { class: 'panel' }, h('div', { class: 'panel-head' }, h('h2', null, 'Upload log')), logBox),
  );

  async function pick(f: File) {
    if (importing) return;
    fileErr.textContent = '';
    if (f.size > MAX_BYTES) {
      fileErr.textContent = `This file is ${(f.size / 1048576).toFixed(1)} MB. Export only the responses sheet and try again.`;
      return;
    }
    fileInfo.textContent = `Reading ${f.name}…`;
    chooseBtn.disabled = true;
    try {
      const X = await import('xlsx');
      const csv = /\.csv$/i.test(f.name) || f.type === 'text/csv';
      const s = readWorkbook(X, csv ? await f.text() : await f.arrayBuffer());
      if (!s.headers.length) throw new Error('This file looks empty.');
      if (!s.rows.length) throw new Error('The file has a header row but no responses below it.');
      sheet = s;
      filename = f.name;
      people = null;
      peopleErr = null;
      lastResult = null;
      saved = await savedMapping;
      mapping = reconcile(saved, s);
      fileInfo.textContent = `${f.name}, ${plural(s.rows.length, 'row')}${s.parts.length > 1 ? ` in ${s.parts.length} sheets` : s.name && !csv ? `, sheet “${s.name}”` : ''}`;
      showSheets(s);
      chooseBtn.textContent = 'Choose another file';
      chooseBtn.className = 'btn';
      buildMapping();
      update();
    } catch (e) {
      fileInfo.textContent = '.xlsx, .xls or .csv, or drop it here';
      sheetsInfo.classList.add('hidden');
      fileCheck.classList.add('hidden');
      fileErr.textContent = e instanceof Error && !('status' in e) ? `Couldn't read this file. ${e.message}` : errMsg(e);
    } finally {
      chooseBtn.disabled = false;
    }
  }

  /**
   * The file check, right under the file: can this file be imported, and does it have the columns the
   * last upload used? Nothing is imported until the button in step 3.
   */
  function showCheck() {
    if (!sheet || !mapping || !checked) return;
    const s = sheet;
    const ready = mappingReady(s, mapping);
    const gone = saved
      ? FIELD_KEYS.filter((k) => saved!.fields[k]?.column && !s.headers.includes(saved!.fields[k].column!)).map((k) => `${FIELD_LABEL[k]} (“${saved!.fields[k].column}”)`)
      : [];
    const tone = !ready ? 'notice-err' : gone.length ? 'notice-warn' : 'notice-ok';
    fileCheck.className = `notice file-check ${tone}`;
    mount(
      fileCheck,
      h('strong', null, ready ? '✓ This file can be imported' : '✗ This file can’t be imported yet'),
      h(
        'ul',
        { class: 'plain-list' },
        h('li', null, `Read ${plural(s.rows.length, 'row')} from ${plural(s.parts.length, 'sheet')}: ${plural(checked.valid.length, 'person', 'people')}${checked.invalid.length ? `, ${plural(checked.invalid.length, 'row')} left out (listed in step 3)` : ''}.`),
        h('li', null, ready ? 'Name and email columns found.' : 'No name or email column found: pick them in step 2.'),
        saved
          ? h('li', null, gone.length ? `Not in this file any more: ${gone.join(', ')}. Pick another column in step 2, or leave it out.` : 'Same columns as the last upload.')
          : h('li', null, 'First upload: check the columns in step 2.'),
        h('li', null, 'Nothing has been imported yet. Step 3 shows who would be added or updated.'),
      ),
    );
  }

  /** Which sheets were read, and which were left out. */
  function showSheets(s: Sheet) {
    const read = s.parts.map((p) => `${p.name} (${nf(p.rows)})`).join(', ');
    mount(
      sheetsInfo,
      s.parts.length > 1 ? ['Read ', h('strong', null, plural(s.parts.length, 'sheet')), `: ${read}. Someone listed in more than one sheet is counted once.`] : null,
      s.skipped.length ? `${s.parts.length > 1 ? ' ' : ''}Left out ${s.skipped.map((x) => `“${x}”`).join(', ')}: no name or email column.` : null,
    );
    sheetsInfo.classList.toggle('hidden', s.parts.length < 2 && !s.skipped.length);
  }

  // ---------- Step 2: mapping ----------
  function buildMapping() {
    if (!sheet || !mapping) return;
    const s = sheet;
    const m = mapping;
    controls.clear();
    const rows = FIELD_KEYS.map((k) => {
      const f = m.fields[k];
      const col = h(
        'select',
        { 'aria-label': `Column for ${FIELD_LABEL[k]}` },
        h('option', { value: '' }, isRegField(k) ? 'Nobody' : 'Not in this file'),
        isRegField(k) ? h('option', { value: ALL, selected: f.mode === 'all' }, 'Everyone in the file') : null,
        s.headers.map((hd) => h('option', { value: hd, selected: hd === f.column }, hd)),
      );
      const c: Controls = { col, result: h('td', { class: 'map-result small' }) };
      let how: Node | string = h('span', { class: 'muted small' }, 'Text');
      if (isRegField(k)) {
        c.mode = h(
          'select',
          { 'aria-label': `How to read ${FIELD_LABEL[k]}` },
          h('option', { value: 'yesno', selected: f.mode !== 'contains' }, 'Yes / No'),
          h('option', { value: 'contains', selected: f.mode === 'contains' }, 'List contains'),
        );
        c.match = h('input', {
          type: 'text',
          value: f.match ?? KIND_LABEL[k],
          'aria-label': `Text to look for, ${FIELD_LABEL[k]}`,
          class: 'in-match',
          autocomplete: 'off',
        });
        how = h('div', { class: 'map-how' }, c.mode, c.match);
      }
      controls.set(k, c);
      return h(
        'tr',
        { 'data-field': k },
        h('th', { scope: 'row' }, FIELD_LABEL[k], k === 'name' || k === 'email' ? h('span', { class: 'req', title: 'Required' }, ' *') : null),
        h('td', null, col),
        h('td', null, how),
        c.result,
      );
    });

    let t = 0;
    const onChange = () => {
      readControls();
      update();
    };
    for (const c of controls.values()) {
      c.col.addEventListener('change', onChange);
      c.mode?.addEventListener('change', onChange);
      c.match?.addEventListener('input', () => {
        clearTimeout(t);
        t = window.setTimeout(onChange, 200);
      });
    }

    mount(
      step2,
      h('div', { class: 'panel-head' }, h('h2', null, '2. Match the columns'), h('span', { class: 'muted small' }, 'Guessed from the file. The choices are saved when you import.')),
      filePreview(s),
      h(
        'div',
        { class: 'table-wrap' },
        h(
          'table',
          { class: 'mapping stack-sm' },
          h('thead', null, h('tr', null, h('th', null, 'Field'), h('th', null, 'Column in your file'), h('th', null, 'How to read it'), h('th', null, 'Result'))),
          h('tbody', null, rows.slice(0, 5), h('tr', { class: 'map-sep' }, h('td', { colspan: 4 }, 'Registrations: who may check in where')), rows.slice(5)),
        ),
      ),
      h(
        'p',
        { class: 'small muted table-note' },
        h('strong', null, 'Yes / No'),
        ': Yes, TRUE, 1, ✓ or x count as yes; blank counts as no. ',
        h('strong', null, 'List contains'),
        ': for a column such as “Quiz + Conference”, type the option to look for. ',
        h('strong', null, 'Everyone in the file'),
        ': for an event that comes with every registration, such as meals.',
      ),
    );
    step2.classList.remove('hidden');
  }

  function readControls() {
    if (!mapping) return;
    for (const [k, c] of controls) {
      const column = c.col.value && c.col.value !== ALL ? c.col.value : null;
      if (!isRegField(k)) mapping.fields[k] = { column, mode: 'text' };
      else {
        const all = c.col.value === ALL;
        const contains = c.mode!.value === 'contains';
        c.mode!.classList.toggle('hidden', all);
        c.match!.classList.toggle('hidden', all || !contains);
        c.mode!.disabled = c.match!.disabled = !column;
        mapping.fields[k] = all ? { column: null, mode: 'all' } : contains ? { column, mode: 'contains', match: c.match!.value.trim() } : { column, mode: 'yesno' };
      }
    }
  }

  /** Recompute rows and refresh the result column and the preview. */
  function update() {
    if (!sheet || !mapping) return;
    readControls();
    checked = checkRows(sheet, mapping);
    const counts = kindCounts(checked.valid);
    const valid = checked.valid;
    for (const [k, c] of controls) {
      const f = mapping.fields[k];
      if (f.mode === 'all') {
        mount(c.result, h('span', null, `Everyone (${nf(valid.length)})`));
        continue;
      }
      if (!f.column) {
        const warn = k === 'name' || k === 'email' || isRegField(k);
        mount(c.result, h('span', { class: warn ? 'warn-text' : 'muted' }, k === 'name' || k === 'email' ? '! Required' : isRegField(k) ? '! Nobody registered' : 'None'));
        continue;
      }
      if (isRegField(k)) {
        const n = counts[k];
        const unclear = checked.unclear[k] ?? 0;
        mount(
          c.result,
          h('span', { class: n ? '' : 'warn-text' }, n ? `${nf(n)} of ${nf(valid.length)}` : '! Nobody matches'),
          unclear ? h('div', { class: 'warn-text' }, `! ${plural(unclear, 'cell')} not understood`) : null,
        );
      } else {
        const samples = valid.slice(0, 3).map((r) => (k === 'name' ? r.name : k === 'email' ? r.email : k === 'phone' ? r.phone : r.institution)).filter(Boolean);
        mount(c.result, h('span', { class: 'muted sample' }, samples.join(', ') || 'Empty'));
      }
    }
    renderPreview();
    void ensurePeople();
    showCheck();
  }

  // ---------- Step 3: preview and import ----------

  /** Everyone already imported, fetched once per file so matching happens in the browser. */
  async function ensurePeople(force = false) {
    if (!sheet || !mapping || !mappingReady(sheet, mapping)) return;
    if (fetching || (people && !force)) return;
    fetching = true;
    peopleErr = null;
    renderPreview();
    try {
      people = (await api<{ people: PersonRow[] }>('/api/admin/upload/people', { timeout: 30_000 })).people;
    } catch (e) {
      peopleErr = e;
    } finally {
      fetching = false;
    }
    renderPreview();
  }

  function renderPreview() {
    if (!sheet || !mapping || !checked) return;
    step3.classList.remove('hidden');
    const head = h('div', { class: 'panel-head' }, h('h2', null, '3. Check and import'));
    if (!mappingReady(sheet, mapping)) {
      mount(step3, head, h('p', { class: 'panel-body muted' }, 'Pick the name and email columns to see what will be imported.'));
      return;
    }
    if (peopleErr) {
      mount(step3, head, h('div', { class: 'panel-body' }, failed(peopleErr, () => void ensurePeople(true))));
      return;
    }
    if (!people) {
      mount(step3, head, h('p', { class: 'panel-body muted' }, 'Checking who is already imported…'));
      return;
    }
    const p = plan(checked, people);
    const n = p.fresh.length;
    const u = p.changes.length;
    const parts = summaryParts(p);
    const progress = h('div', { class: 'progress hidden', 'aria-live': 'polite' });
    const label = n && u ? `Add ${nf(n)}, update ${nf(u)}` : n ? `Add ${plural(n, 'new person', 'new people')}` : u ? `Update ${plural(u, 'person', 'people')}` : 'Nothing to import';
    const importBtn = h('button', { class: 'btn btn-primary', type: 'button', disabled: (n === 0 && u === 0) || importing }, label);
    const err = h('p', { class: 'form-error', role: 'alert' });
    importBtn.onclick = () => void doImport(importBtn, progress, err);
    const say = n || u
      ? [n ? `${plural(n, 'new person', 'new people')} will be added` : '', u ? `${plural(u, 'person', 'people')} updated` : ''].filter(Boolean).join(' and ') + '.'
      : 'Nothing new. Everyone in this file is already in Pravesh, unchanged.';

    mount(
      step3,
      head,
      h(
        'div',
        { class: 'panel-body stack' },
        lastResult,
        h(
          'div',
          null,
          h('p', { class: 'summary' }, parts.map((x, i) => [i ? ', ' : '', x.strong ? h('strong', null, x.text) : x.text])),
          h('p', { class: 'summary-say' }, say),
        ),
        n ? perEvent(p.fresh) : null,
        unmappedNotice(),
        reportDetails(toReport(p, sheet, mapping)),
        h('div', { class: 'row' }, importBtn, h('span', { class: 'muted small' }, filename)),
        progress,
        err,
      ),
    );
  }

  function perEvent(rows: { regs: number }[]) {
    const counts = kindCounts(rows);
    return h(
      'div',
      { class: 'per-event' },
      h('span', { class: 'muted small' }, 'New people by event: '),
      KINDS.map((k, i) => {
        const f = mapping!.fields[k];
        const unmapped = !f.column && f.mode !== 'all';
        const zero = counts[k] === 0;
        return [
          i ? h('span', { class: 'muted', 'aria-hidden': 'true' }, ', ') : null,
          h('span', { class: zero ? 'warn-text' : '' }, `${KIND_LABEL[k]} `, h('strong', { class: 'num' }, nf(counts[k])), unmapped ? ' (not mapped)' : zero ? ' !' : ''),
        ];
      }),
    );
  }

  function unmappedNotice() {
    const missing = KINDS.filter((k) => !mapping!.fields[k].column && mapping!.fields[k].mode !== 'all');
    if (!missing.length) return null;
    const names = missing.map((k) => KIND_LABEL[k]);
    return h(
      'div',
      { class: 'notice notice-warn' },
      h('strong', null, `! ${names.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not mapped.`),
      ` People imported now won't be registered for ${names.map((x) => x.toLowerCase()).join(', ')}, and those windows will turn them away. Pick a column above, or “Everyone in the file”.`,
    );
  }

  async function doImport(btn: HTMLButtonElement, progress: HTMLElement, err: HTMLElement) {
    if (!sheet || !mapping || !checked || !people || importing) return;
    const p = plan(checked, people);
    const rows = p.fresh.map(toImportRow);
    const updates = p.changes.map((ch) => ({ ...toImportRow(ch.row), id: ch.id }));
    const work = rows.length + updates.length;
    if (!work) return;
    importing = true;
    btn.disabled = true;
    chooseBtn.disabled = true;
    err.textContent = '';
    progress.classList.remove('hidden');
    const show = (done: number) => mount(progress, h('div', { class: 'small' }, `Importing… ${nf(done)} of ${nf(work)}`), bar(done, work));
    show(0);
    let sent = 0;
    let inserted = 0;
    let updated = 0;
    try {
      const { uploadId } = await api<{ uploadId: number }>('/api/admin/upload/start', {
        body: { filename, total: p.people, skipped: p.same, invalid: p.invalid.length, mapping, report: toReport(p, sheet, mapping) },
      });
      for (let i = 0; i < rows.length; i += CHUNK) {
        const chunk = rows.slice(i, i + CHUNK);
        const r = await withRetry(() => api<{ inserted: number }>('/api/admin/upload/rows', { body: { uploadId, rows: chunk }, timeout: 30_000 }));
        inserted += r.inserted;
        sent += chunk.length;
        show(sent);
      }
      for (let i = 0; i < updates.length; i += CHUNK) {
        const chunk = updates.slice(i, i + CHUNK);
        const r = await withRetry(() => api<{ updated: number }>('/api/admin/upload/update', { body: { uploadId, rows: chunk }, timeout: 30_000 }));
        updated += r.updated;
        sent += chunk.length;
        show(sent);
      }
      await api<{ upload: UploadLog }>('/api/admin/upload/finish', { body: { uploadId } });
      const done = [inserted ? `${plural(inserted, 'person', 'people')} added` : '', updated ? `${plural(updated, 'person', 'people')} updated` : '']
        .filter(Boolean)
        .join(', ') || 'Nothing changed';
      lastResult = h(
        'div',
        { class: 'notice notice-ok', role: 'status' },
        h('strong', null, `✓ ${done}.`),
        inserted ? ' Their pass emails wait in the yellow bar at the top: press Send new emails when you are ready.' : '',
      );
      toast(done, 'ok');
      app.refreshMail();
    } catch (e) {
      err.textContent = `Import stopped after ${nf(sent)} of ${nf(work)}: ${errMsg(e)} Click the button again to continue; people already added are not added twice.`;
    } finally {
      importing = false;
      chooseBtn.disabled = false;
      void loadLog();
      // Fetch everyone again so the preview shows what just happened.
      people = null;
      void ensurePeople(true);
    }
  }

  async function loadLog() {
    try {
      const { uploads } = await api<{ uploads: UploadLog[] }>('/api/admin/uploads');
      mount(
        logBox,
        uploads.length
          ? h(
              'div',
              { class: 'table-wrap' },
              h(
                'table',
                { class: 'stack-sm' },
                h(
                  'thead',
                  null,
                  h(
                    'tr',
                    null,
                    h('th', null, 'When'), h('th', null, 'File'), h('th', null, 'By'), h('th', { class: 'num' }, 'People'),
                    h('th', { class: 'num' }, 'New'), h('th', { class: 'num' }, 'Updated'), h('th', { class: 'num' }, 'Unchanged'), h('th', { class: 'num' }, 'Rows left out'),
                  ),
                ),
                h(
                  'tbody',
                  null,
                  uploads.map((u) =>
                    h(
                      'tr',
                      {
                        class: 'clickable',
                        onclick: (ev: MouseEvent) => {
                          if (!(ev.target as Element).closest('a')) location.hash = `#/import/${u.id}`;
                        },
                      },
                      h('td', { class: 'nowrap' }, stamp(u.createdAt)),
                      h('td', { class: 'break' }, h('a', { href: `#/import/${u.id}`, title: 'Open the report of this upload' }, u.filename)),
                      h('td', null, u.by ?? '–'),
                      h('td', { class: 'num' }, nf(u.total)),
                      h('td', { class: 'num' }, h('strong', null, nf(u.newRows))),
                      h('td', { class: 'num' }, nf(u.updated)),
                      h('td', { class: 'num' }, nf(u.skipped)),
                      h('td', { class: 'num' }, nf(u.invalid)),
                    ),
                  ),
                ),
              ),
            )
          : h('p', { class: 'panel-body muted' }, 'Nothing imported yet.'),
      );
    } catch (e) {
      mount(logBox, h('div', { class: 'panel-body' }, failed(e, () => void loadLog())));
    }
  }
  void loadLog();

  const guard = (ev: BeforeUnloadEvent) => {
    if (importing) {
      ev.preventDefault();
      ev.returnValue = '';
    }
  };
  addEventListener('beforeunload', guard);
  return () => removeEventListener('beforeunload', guard);
}) satisfies View;

async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    // One retry for flaky mobile data; the server skips rows it already has.
    await new Promise((r) => setTimeout(r, 1500));
    return fn();
  }
}

/** Header row and the first few responses, so the admin can see what the columns hold. */
function filePreview(s: Sheet) {
  const cut = (v: string) => (v.length > 40 ? v.slice(0, 39) + '…' : v);
  return h(
    'details',
    { class: 'file-preview' },
    h('summary', null, `File preview: ${plural(s.headers.length, 'column')}, header on row ${s.headerLine}`),
    h(
      'div',
      { class: 'table-wrap' },
      h(
        'table',
        { class: 'sheet' },
        h('thead', null, h('tr', null, h('th', { class: 'num' }, s.headerLine), s.headers.map((x) => h('th', { title: x }, cut(x))))),
        h('tbody', null, s.rows.slice(0, 3).map((r) => h('tr', null, h('td', { class: 'num muted' }, r.line), r.cells.map((c) => h('td', { title: c }, cut(c)))))),
      ),
    ),
  );
}

/** A collapsible list under the import summary. Hidden when empty. */
function box(title: string, note: string, head: string[], rows: (Node | string)[][], open: boolean, limit = LIST_LIMIT): HTMLElement | null {
  if (!rows.length) return null;
  const more = rows.length - limit;
  return h(
    'details',
    { class: 'problems', open },
    h('summary', null, title),
    h('p', { class: 'small muted' }, note),
    h(
      'div',
      { class: 'table-wrap' },
      h(
        'table',
        { class: 'stack-sm' },
        h('thead', null, h('tr', null, head.map((x) => h('th', null, x)))),
        h('tbody', null, rows.slice(0, limit).map((r) => h('tr', null, r.map((c) => h('td', null, c))))),
      ),
    ),
    more > 0 ? h('p', { class: 'small muted' }, `And ${nf(more)} more.`) : null,
  );
}

/** The lists behind the numbers: what changes, what was corrected, and what needs a look. */
function reportDetails(r: UploadReport, added?: UploadDetail['added']): HTMLElement | null {
  const muted = (t: string) => h('span', { class: 'muted' }, t);
  const person = (id: number, name: string) => h('a', { href: `#/people/${id}` }, name);
  const boxes: (Node | null)[] = [
    added
      ? box(
          `${plural(added.length, 'person', 'people')} added by this upload`,
          'With their name as it is now. Open someone for their pass and every scan.',
          ['Code', 'Name', 'Email'],
          added.map((p) => [regCode(p.id), person(p.id, p.name), p.email || muted('None')]),
          false,
          5000,
        )
      : null,
    box(
      `${plural(r.changes.length, 'person', 'people')} ${added ? 'updated' : 'to update'}`,
      'The sheet changed for these people. Their pass link stays the same. A new email address gets the pass email again.',
      ['Code', 'Name', 'What changes'],
      r.changes.map((ch) => [regCode(ch.id), person(ch.id, ch.name), h('span', null, ch.lines.map((t, i) => [i ? h('br') : null, t]))]),
      r.changes.length <= 10,
    ),
    box(
      `${plural(r.fixed.length, 'email', 'emails')} corrected`,
      'These had an obvious typo, fixed for the import. Correct them in the sheet too.',
      ['Where', 'Name', 'In the sheet', 'Used'],
      r.fixed.map((f) => [f.where, f.name, f.typed, f.email]),
      true,
    ),
    box(
      `${plural(r.noEmail.length, 'person', 'people')} without a usable email`,
      'They are added so the desk can find them by name, but no pass email goes out. Fix the email in the sheet and upload it again.',
      ['Where', 'Name', 'In the sheet'],
      r.noEmail.map((x) => [x.where, x.name, x.typed || muted('Empty')]),
      true,
    ),
    box(
      `${plural(r.shared.length, 'email', 'emails')} shared by more than one person`,
      'Each person gets their own pass, all sent to the same address.',
      ['Email', 'People'],
      r.shared.map((x) => [x.email, x.names.join(', ')]),
      r.shared.length <= 10,
    ),
    box(
      `${plural(r.repeats.length, 'row', 'rows')} listing someone twice`,
      'The same email and name again in the same sheet. They are counted once.',
      ['Where', 'Name', 'Email', 'First listed'],
      r.repeats.map((x) => [x.where, x.name, x.email, `Row ${x.first}`]),
      false,
    ),
    box(
      `${plural(r.invalid.length, 'row', 'rows')} left out`,
      'Rows without a name are not imported.',
      ['Where', 'Name', 'Email', 'Problem'],
      r.invalid.map((x) => [x.where, x.name || muted('None'), x.email || muted('None'), x.reason]),
      true,
    ),
    box(
      `${plural(r.missing.length, 'person', 'people')} in Pravesh but not in this file`,
      'They stay, with their pass and check-ins. An upload never removes anyone.',
      ['Code', 'Name', 'Email'],
      r.missing.map((e) => [regCode(e.id), person(e.id, e.name), e.email || muted('None')]),
      false,
    ),
    r.cut ? h('p', { class: 'small muted' }, 'Some lists were very long and are shortened here.') : null,
  ];
  const shown = boxes.filter(Boolean);
  return shown.length ? h('div', { class: 'stack-tight' }, shown) : null;
}

/** An earlier upload, opened from the upload log: its numbers, its report and who it added. */
function savedUpload(root: HTMLElement, id: number) {
  const body = h('div', { class: 'stack' }, loading());
  mount(root, h('p', null, h('a', { href: '#/import' }, '← Import')), pageHead('Upload'), body);
  const load = async () => {
    try {
      const d = await api<UploadDetail>(`/api/admin/uploads/${id}`);
      document.title = `${d.upload.filename} · Import`;
      mount(body, ...savedReport(d));
    } catch (e) {
      mount(body, failed(e, () => void load()));
    }
  };
  void load();
}

function savedReport(d: UploadDetail): Node[] {
  const u = d.upload;
  const r = d.report;
  const fig = (n: number, label: string) => h('div', { class: 'fig' }, h('div', { class: 'fig-n digits' }, nf(n)), h('div', { class: 'fig-l' }, label));
  const sheets = r && r.sheets.length > 1
    ? h('p', { class: 'small muted' }, `Read ${plural(r.sheets.length, 'sheet')}: ${r.sheets.map((x) => `${x.name} (${nf(x.rows)})`).join(', ')}.`,
        r.skipped.length ? ` Left out ${r.skipped.map((x) => `“${x}”`).join(', ')}.` : '')
    : null;
  const events = r && r.fresh
    ? h('p', { class: 'small' }, h('span', { class: 'muted' }, 'New people by event: '),
        KINDS.filter((k) => r.perEvent[k]).map((k, i) => [i ? ', ' : '', `${KIND_LABEL[k]} `, h('strong', null, nf(r.perEvent[k] ?? 0))]))
    : null;
  return [
    h(
      'section',
      { class: 'panel panel-body stack' },
      h('h2', { class: 'break' }, u.filename),
      h('p', { class: 'muted' }, `${stamp(u.createdAt)}${u.by ? `, by ${u.by}` : ''}`),
      sheets,
    ),
    h(
      'section',
      { class: 'panel figures-panel' },
      h('div', { class: 'figures' }, fig(u.total, 'People in the file'), fig(u.newRows, 'Added'), fig(u.updated, 'Updated'), fig(u.skipped, 'Unchanged'), fig(u.invalid, 'Rows left out')),
    ),
    events,
    r
      ? reportDetails(r, d.added)
      : h(
          'div',
          { class: 'stack-tight' },
          h('p', { class: 'muted' }, 'This upload was made before reports were kept, so only the numbers and the people it added are shown.'),
          reportDetails({ sheets: [], skipped: [], people: 0, fresh: 0, updated: 0, same: 0, leftOut: 0, perEvent: {}, fixed: [], noEmail: [], shared: [], repeats: [], invalid: [], changes: [], missing: [] }, d.added),
        ),
  ].filter((x): x is HTMLElement => x !== null);
}

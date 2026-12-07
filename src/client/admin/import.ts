// Import: pick the Google Forms export, map columns, preview, then send new rows in chunks.
// The file is parsed in the browser; SheetJS loads only when a file is picked.

import { EMAIL_RE, KINDS, KIND_LABEL, api, h, mount, normEmail, toast, type Kind } from '../lib';
import type { ColumnMapping, FieldKey, UploadLog } from '../../shared/api';
import {
  FIELD_KEYS,
  FIELD_LABEL,
  checkRows,
  isRegField,
  kindCounts,
  mappingReady,
  plan,
  readWorkbook,
  reconcile,
  summaryParts,
  toImportRow,
  type Checked,
  type Sheet,
} from './mapping';
import { bar, errMsg, failed, loading, nf, pageHead, plural, run, stamp, type View } from './ui';

const CHUNK = 100;
const MAX_BYTES = 15 * 1024 * 1024;
const LIST_LIMIT = 50;

interface Controls {
  col: HTMLSelectElement;
  mode?: HTMLSelectElement;
  match?: HTMLInputElement;
  result: HTMLElement;
}

export const importView = ((root: HTMLElement) => {
  let sheet: Sheet | null = null;
  let filename = '';
  let mapping: ColumnMapping | null = null;
  let checked: Checked | null = null;
  let existing: { key: string; set: Set<string> } | null = null;
  let existingErr: unknown = null;
  let fetching = '';
  let importing = false;
  let lastResult: Node | null = null;
  const controls = new Map<FieldKey, Controls>();

  const savedMapping = api<{ mapping: ColumnMapping | null }>('/api/admin/upload/mapping')
    .then((r) => r.mapping)
    .catch(() => null);

  // ---------- Step 1: file ----------
  const input = h('input', { type: 'file', accept: '.xlsx,.xls,.csv', class: 'sr-only', tabindex: -1, 'aria-hidden': 'true' });
  const chooseBtn = h('button', { class: 'btn btn-primary', type: 'button', onclick: () => input.click() }, 'Choose file');
  const fileInfo = h('span', { class: 'muted small' }, '.xlsx, .xls or .csv · or drop it here');
  const fileErr = h('p', { class: 'form-error', role: 'alert' });
  const step1 = h(
    'section',
    { class: 'panel drop' },
    h('div', { class: 'panel-head' }, h('h2', null, '1. Choose the file')),
    h(
      'div',
      { class: 'panel-body' },
      h('p', null, 'Download the full Google Forms responses and upload the whole file every time. New emails are added; people already imported are skipped and never changed.'),
      h('div', { class: 'row' }, chooseBtn, fileInfo, input),
      fileErr,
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
      existing = null;
      existingErr = null;
      lastResult = null;
      mapping = reconcile(await savedMapping, s);
      fileInfo.textContent = `${f.name} · ${plural(s.rows.length, 'row')}${s.name ? ` · sheet “${s.name}”` : ''}`;
      chooseBtn.textContent = 'Choose another file';
      chooseBtn.className = 'btn';
      buildMapping();
      update();
    } catch (e) {
      fileInfo.textContent = '.xlsx, .xls or .csv · or drop it here';
      fileErr.textContent = e instanceof Error && !('status' in e) ? `Couldn't read this file. ${e.message}` : errMsg(e);
    } finally {
      chooseBtn.disabled = false;
    }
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
        h('option', { value: '' }, 'Not in this file'),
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
      h('div', { class: 'panel-head' }, h('h2', null, '2. Match the columns'), h('span', { class: 'muted small' }, 'Guessed from the headers. The mapping is saved when you import.')),
      filePreview(s),
      h(
        'div',
        { class: 'table-wrap' },
        h(
          'table',
          { class: 'mapping stack-sm' },
          h('thead', null, h('tr', null, h('th', null, 'Field'), h('th', null, 'Column in your file'), h('th', null, 'How to read it'), h('th', null, 'Result'))),
          h('tbody', null, rows.slice(0, 4), h('tr', { class: 'map-sep' }, h('td', { colspan: 4 }, 'Registrations: who may check in where')), rows.slice(4)),
        ),
      ),
      h(
        'p',
        { class: 'small muted table-note' },
        h('strong', null, 'Yes / No'),
        ': Yes, TRUE, 1, ✓ or x count as yes; blank counts as no. ',
        h('strong', null, 'List contains'),
        ': for a checkbox question such as “Quiz, Conference”, type the option to look for.',
      ),
    );
    step2.classList.remove('hidden');
  }

  function readControls() {
    if (!mapping) return;
    for (const [k, c] of controls) {
      const column = c.col.value || null;
      if (!isRegField(k)) mapping.fields[k] = { column, mode: 'text' };
      else {
        const contains = c.mode!.value === 'contains';
        c.match!.classList.toggle('hidden', !contains);
        c.mode!.disabled = c.match!.disabled = !column;
        mapping.fields[k] = contains ? { column, mode: 'contains', match: c.match!.value.trim() } : { column, mode: 'yesno' };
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
      if (!f.column) {
        const warn = k === 'name' || k === 'email' || isRegField(k);
        mount(c.result, h('span', { class: warn ? 'warn-text' : 'muted' }, k === 'name' || k === 'email' ? '! Required' : isRegField(k) ? '! Nobody registered' : '–'));
        continue;
      }
      if (isRegField(k)) {
        const n = counts[k];
        const unclear = checked.unclear[k] ?? 0;
        mount(
          c.result,
          h('span', { class: n ? '' : 'warn-text' }, n ? `${nf(n)} of ${nf(valid.length)} yes` : '! Nobody matches'),
          unclear ? h('div', { class: 'warn-text' }, `! ${plural(unclear, 'cell')} not understood`) : null,
        );
      } else {
        const samples = valid.slice(0, 3).map((r) => (k === 'name' ? r.name : k === 'email' ? r.email : k === 'phone' ? r.phone : r.institution)).filter(Boolean);
        mount(c.result, h('span', { class: 'muted sample' }, samples.join(', ') || 'Empty'));
      }
    }
    renderPreview();
    void ensureExisting();
  }

  // ---------- Step 3: preview and import ----------
  function emailKey() {
    return mapping?.fields.email.column ?? '';
  }

  /** All valid-looking emails in the email column, so the check holds whatever else is mapped. */
  function fileEmails(): string[] {
    if (!sheet) return [];
    const i = sheet.headers.indexOf(emailKey());
    if (i < 0) return [];
    const set = new Set<string>();
    for (const r of sheet.rows) {
      const e = normEmail(r.cells[i] ?? '');
      if (EMAIL_RE.test(e)) set.add(e);
    }
    return [...set];
  }

  async function ensureExisting(force = false) {
    if (!sheet || !mapping || !mappingReady(sheet, mapping)) return;
    const key = `${filename}|${emailKey()}`;
    if (!force && (existing?.key === key || fetching === key)) return;
    fetching = key;
    existingErr = null;
    renderPreview();
    try {
      const r = await api<{ existing: string[] }>('/api/admin/upload/preview', { body: { emails: fileEmails() }, timeout: 30_000 });
      if (fetching !== key) return;
      existing = { key, set: new Set(r.existing.map(normEmail)) };
    } catch (e) {
      if (fetching !== key) return;
      existingErr = e;
    } finally {
      if (fetching === key) fetching = '';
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
    const key = `${filename}|${emailKey()}`;
    if (existingErr) {
      mount(step3, head, h('div', { class: 'panel-body' }, failed(existingErr, () => void ensureExisting(true))));
      return;
    }
    if (!existing || existing.key !== key) {
      mount(step3, head, h('p', { class: 'panel-body muted' }, 'Checking who is already imported…'));
      return;
    }
    const p = plan(checked, existing.set);
    const n = p.fresh.length;
    const parts = summaryParts(p);
    const progress = h('div', { class: 'progress hidden', 'aria-live': 'polite' });
    const importBtn = h('button', { class: 'btn btn-primary', type: 'button', disabled: n === 0 || importing }, n ? `Import ${plural(n, 'new person', 'new people')}` : 'Nothing to import');
    const err = h('p', { class: 'form-error', role: 'alert' });
    importBtn.onclick = () => void doImport(importBtn, progress, err);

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
          h('p', { class: 'summary' }, parts.map((x, i) => [i ? ' · ' : '', x.strong ? h('strong', null, x.text) : x.text])),
          h('p', { class: 'summary-say' }, n ? `${plural(n, 'new person', 'new people')} will be added.` : 'Nothing new to import. Everyone in this file is already in Pravesh.'),
        ),
        n ? perEvent(p.fresh) : null,
        unmappedNotice(),
        problems(p.invalid, p.repeats),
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
        const unmapped = !mapping!.fields[k].column;
        const zero = counts[k] === 0;
        return [
          i ? h('span', { class: 'muted', 'aria-hidden': 'true' }, ' · ') : null,
          h(
            'span',
            { class: zero ? 'warn-text' : '' },
            `${KIND_LABEL[k]} `,
            h('strong', { class: 'num' }, nf(counts[k])),
            unmapped ? ' (not mapped)' : zero ? ' !' : '',
          ),
        ];
      }),
    );
  }

  function unmappedNotice() {
    const missing = KINDS.filter((k) => !mapping!.fields[k].column);
    if (!missing.length) return null;
    const names = missing.map((k) => KIND_LABEL[k]);
    return h(
      'div',
      { class: 'notice notice-warn' },
      h('strong', null, `! ${names.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not mapped.`),
      ` People imported now won't be registered for ${names.map((x) => x.toLowerCase()).join(', ')}, and those windows will turn them away. Pick the column above.`,
    );
  }

  function problems(invalid: ReturnType<typeof plan>['invalid'], repeats: ReturnType<typeof plan>['repeats']) {
    if (!invalid.length && !repeats.length) return null;
    const rows: Node[] = [];
    for (const r of invalid.slice(0, LIST_LIMIT))
      rows.push(h('tr', null, h('td', { class: 'num' }, r.line), h('td', null, r.name || h('span', { class: 'muted' }, '–')), h('td', null, r.email || h('span', { class: 'muted' }, '–')), h('td', null, h('span', { class: 'chip chip-err' }, '✕ Skipped'), ' ', r.reason)));
    for (const r of repeats.slice(0, LIST_LIMIT))
      rows.push(h('tr', null, h('td', { class: 'num' }, r.line), h('td', null, r.name), h('td', null, r.email), h('td', null, h('span', { class: 'chip' }, 'Repeat'), ` Same email as row ${r.firstLine}; the first one is kept`)));
    const more = Math.max(0, invalid.length - LIST_LIMIT) + Math.max(0, repeats.length - LIST_LIMIT);
    return h(
      'details',
      { class: 'problems', open: invalid.length + repeats.length <= 10 },
      h('summary', null, `${plural(invalid.length, 'invalid row')}${repeats.length ? `, ${plural(repeats.length, 'repeated email')}` : ''}`),
      h(
        'div',
        { class: 'table-wrap' },
        h('table', { class: 'stack-sm' }, h('thead', null, h('tr', null, h('th', { class: 'num' }, 'Row'), h('th', null, 'Name'), h('th', null, 'Email'), h('th', null, 'Problem'))), h('tbody', null, rows)),
      ),
      more ? h('p', { class: 'small muted' }, `And ${nf(more)} more.`) : null,
    );
  }

  async function doImport(btn: HTMLButtonElement, progress: HTMLElement, err: HTMLElement) {
    if (!sheet || !mapping || !checked || !existing || importing) return;
    const p = plan(checked, existing.set);
    const rows = p.fresh.map(toImportRow);
    if (!rows.length) return;
    importing = true;
    btn.disabled = true;
    chooseBtn.disabled = true;
    err.textContent = '';
    progress.classList.remove('hidden');
    const show = (done: number) =>
      mount(progress, h('div', { class: 'small' }, `Importing… ${nf(done)} of ${nf(rows.length)}`), bar(done, rows.length));
    show(0);
    let sent = 0;
    let inserted = 0;
    let skipped = 0;
    try {
      const { uploadId } = await api<{ uploadId: number }>('/api/admin/upload/start', {
        body: { filename, total: p.total, skipped: p.already + p.repeats.length, invalid: p.invalid.length, mapping },
      });
      for (let i = 0; i < rows.length; i += CHUNK) {
        const chunk = rows.slice(i, i + CHUNK);
        const r = await withRetry(() => api<{ inserted: number; skipped: number }>('/api/admin/upload/rows', { body: { uploadId, rows: chunk }, timeout: 30_000 }));
        inserted += r.inserted;
        skipped += r.skipped;
        sent += chunk.length;
        show(sent);
      }
      await api<{ upload: UploadLog }>('/api/admin/upload/finish', { body: { uploadId } });
      lastResult = h(
        'div',
        { class: 'notice notice-ok', role: 'status' },
        h('strong', null, `✓ ${plural(inserted, 'person', 'people')} added.`),
        skipped ? ` ${plural(skipped, 'row was', 'rows were')} already there.` : '',
        ' Next: ',
        h('a', { href: '#/email' }, 'export them for the pass email'),
        '.',
      );
      toast(`${plural(inserted, 'person', 'people')} added`, 'ok');
    } catch (e) {
      err.textContent = `Import stopped after ${nf(sent)} of ${nf(rows.length)}: ${errMsg(e)} Click Import again to continue; people already added are skipped.`;
    } finally {
      importing = false;
      chooseBtn.disabled = false;
      void loadLog();
      // Refresh "already imported" so the counts reflect what just happened.
      existing = null;
      void ensureExisting(true);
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
                h('thead', null, h('tr', null, h('th', null, 'When'), h('th', null, 'File'), h('th', null, 'By'), h('th', { class: 'num' }, 'Rows'), h('th', { class: 'num' }, 'New'), h('th', { class: 'num' }, 'Skipped'), h('th', { class: 'num' }, 'Invalid'))),
                h(
                  'tbody',
                  null,
                  uploads.map((u) =>
                    h(
                      'tr',
                      null,
                      h('td', { class: 'nowrap' }, stamp(u.createdAt)),
                      h('td', { class: 'break' }, u.filename),
                      h('td', null, u.by ?? '–'),
                      h('td', { class: 'num' }, nf(u.total)),
                      h('td', { class: 'num' }, h('strong', null, nf(u.newRows))),
                      h('td', { class: 'num' }, nf(u.skipped)),
                      h('td', { class: 'num' }, u.invalid ? nf(u.invalid) : '0'),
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

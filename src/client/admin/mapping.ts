// Excel import: column mapping, value parsing and row checks. Pure functions, no DOM,
// so they run in unit tests. SheetJS is passed in by the caller (it is loaded lazily).

import type * as XLSX from 'xlsx';
import { EMAIL_RE, KINDS, KIND_BIT, KIND_LABEL, fold, isKind, normEmail, type Kind } from '../../shared/core';
import type { ColumnMapping, FieldKey, FieldMap, ImportRow } from '../../shared/api';

export const FIELD_KEYS: FieldKey[] = ['name', 'email', 'phone', 'institution', ...KINDS];
export const TEXT_FIELDS = ['name', 'email', 'phone', 'institution'] as const;
export type TextField = (typeof TEXT_FIELDS)[number];

export const FIELD_LABEL: Record<FieldKey, string> = {
  name: 'Name',
  email: 'Email',
  phone: 'Phone',
  institution: 'Institution',
  ...KIND_LABEL,
};

export const isRegField = (k: FieldKey): k is Kind => isKind(k);

// ---------- Sheet ----------

export interface SheetRow {
  line: number; // row number in the spreadsheet (1-based), for error messages
  cells: string[];
}
export interface Sheet {
  name: string;
  headers: string[];
  headerLine: number;
  rows: SheetRow[]; // blank rows dropped
}

type Xlsx = Pick<typeof XLSX, 'read' | 'utils'>;

/** Read the first sheet of a workbook. Pass a string for CSV text, bytes for anything else. */
export function readWorkbook(X: Xlsx, data: ArrayBuffer | Uint8Array | string): Sheet {
  const wb = typeof data === 'string' ? X.read(data, { type: 'string' }) : X.read(data, { type: 'array' });
  const name = wb.SheetNames[0] ?? '';
  const ws = wb.Sheets[name];
  if (!ws || !ws['!ref']) return { name, headers: [], headerLine: 0, rows: [] };
  const first = X.utils.decode_range(ws['!ref']).s.r + 1;
  const aoa = X.utils.sheet_to_json<unknown[]>(ws, { header: 1, raw: false, defval: '', blankrows: true });
  return toSheet(aoa, first, name);
}

const cellText = (v: unknown) => (v === null || v === undefined ? '' : String(v).replace(/\r\n?/g, '\n').trim());

/** Spreadsheet column letter: 0 -> A, 26 -> AA. */
export function colName(i: number): string {
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

/** Rows of cells -> header row + data rows. The header is the first non-blank row. */
export function toSheet(aoa: unknown[][], firstLine = 1, name = ''): Sheet {
  const hi = aoa.findIndex((r) => Array.isArray(r) && r.some((c) => cellText(c) !== ''));
  if (hi < 0) return { name, headers: [], headerLine: 0, rows: [] };
  let width = 0;
  for (let i = hi; i < aoa.length; i++) width = Math.max(width, aoa[i]?.length ?? 0);

  const seen = new Map<string, number>();
  const headers: string[] = [];
  for (let c = 0; c < width; c++) {
    let t = cellText(aoa[hi][c]).replace(/\s+/g, ' ') || `Column ${colName(c)}`;
    const n = (seen.get(t.toLowerCase()) ?? 0) + 1;
    seen.set(t.toLowerCase(), n);
    if (n > 1) t = `${t} (${n})`;
    headers.push(t);
  }

  const rows: SheetRow[] = [];
  for (let i = hi + 1; i < aoa.length; i++) {
    const src = aoa[i] ?? [];
    const cells = headers.map((_, c) => cellText(src[c]));
    if (cells.some((c) => c !== '')) rows.push({ line: firstLine + i, cells });
  }
  return { name, headers, headerLine: firstLine + hi, rows };
}

// ---------- Cell values ----------

const YES = new Set(['yes', 'y', 'true', '1', 'checked', 'x', '✓', '✔', '✔️', '☑', '☑️', '✅', 'on', 'registered', 'attending']);
const NO = new Set(['no', 'n', 'false', '0', 'unchecked', '-', '–', '—', '✗', '✘', 'off', 'none', 'na', 'n/a', 'not attending']);

/** Yes/No cell -> true / false; blank is no; null when the text is not understood. */
export function yesNo(cell: string): boolean | null {
  const s = cell.trim().toLowerCase().replace(/\s+/g, ' ');
  if (s === '' || NO.has(s)) return false;
  if (YES.has(s)) return true;
  if (/^yes\b/.test(s)) return true; // "Yes, I will attend"
  if (/^no\b/.test(s)) return false;
  return null;
}

/** Lowercase words only: accents, punctuation and hyphens become spaces. */
export const words = (s: string) => fold(s).replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();

/** Checkbox-list cell ("Quiz, Conference") contains the item `match`. Case, accents and punctuation are ignored. */
export function containsItem(cell: string, match: string): boolean {
  const m = words(match);
  return m !== '' && ` ${words(cell)} `.includes(` ${m} `);
}

/** Whether a registration cell means "registered". */
export function cellFlag(cell: string, f: FieldMap): boolean {
  if (f.mode === 'contains') return containsItem(cell, f.match ?? '');
  return yesNo(cell) === true;
}

// ---------- Mapping ----------

export function emptyMapping(): ColumnMapping {
  const fields = {} as Record<FieldKey, FieldMap>;
  for (const k of FIELD_KEYS) fields[k] = { column: null, mode: isKind(k) ? 'yesno' : 'text' };
  return { fields };
}

const EXCLUDE_NAME = /\b(college|institut\w*|university|school|organi[sz]ation|company|hospital|department|dept|guide|mentor|team|father|mother|parent|guardian|user ?name|file|event)\b/;
const KIND_RE: Record<Kind, RegExp> = {
  quiz: /\bquiz\b/,
  conference: /\b(conference|conf)\b/,
  breakfast: /\bbreakfast\b/,
  lunch: /\blunch\b/,
  high_tea: /\b(high tea|hi tea|evening tea|tea)\b/,
};

interface Col {
  i: number;
  header: string; // words(header)
  values: string[]; // non-empty cells
}

function columns(sheet: Sheet): Col[] {
  return sheet.headers.map((h, i) => ({
    i,
    header: words(h),
    values: sheet.rows.map((r) => r.cells[i]).filter((v) => v !== ''),
  }));
}

const frac = (n: number, d: number) => (d ? n / d : 0);

function best(cols: Col[], score: (c: Col) => number, min: number): Col | null {
  let top: Col | null = null;
  let topScore = min;
  for (const c of cols) {
    const s = score(c);
    if (s > topScore) {
      top = c;
      topScore = s;
    }
  }
  return top;
}

function scoreEmail(c: Col): number {
  const header = /\be ?mail\b/.test(c.header) ? 5 : 0;
  return header + 10 * frac(c.values.filter((v) => EMAIL_RE.test(v.trim())).length, c.values.length);
}

function scoreName(c: Col): number {
  const h = c.header;
  if (EXCLUDE_NAME.test(h)) return 0;
  let s = 0;
  if (/\b(full name|your name|student name|participant name|attendee name|delegate name|candidate name)\b/.test(h) || /^name of (the )?(student|participant|attendee|delegate|candidate)\b/.test(h)) s = 10;
  else if (h === 'name') s = 9;
  else if (/\bname\b/.test(h) && !/\b(first|last|middle|sur)\s?name\b/.test(h)) s = 6;
  else if (/\bfirst name\b/.test(h)) s = 3;
  if (!s) return 0;
  const emails = c.values.filter((v) => EMAIL_RE.test(v)).length;
  return frac(emails, c.values.length) > 0.5 ? 0 : s;
}

function scorePhone(c: Col): number {
  if (!/\b(phone|mobile|contact|whatsapp|whats app|cell|tel|telephone)\b/.test(c.header)) return 0;
  if (/\be ?mail\b/.test(c.header)) return 0;
  const digits = c.values.filter((v) => v.replace(/\D/g, '').length >= 8).length;
  return 5 + 5 * frac(digits, c.values.length);
}

function scoreInstitution(c: Col): number {
  if (/\b(college|institut\w*|university|school|organi[sz]ation|affiliation|hospital|company)\b/.test(c.header)) return 5;
  return 0;
}

/** Items of a checkbox-list cell that look like a short option, not a free-text sentence. */
const items = (cell: string) =>
  cell
    .split(/[,;\n|/]+/)
    .map((s) => words(s))
    .filter((s) => s !== '' && s.split(' ').length <= 5);

interface KindGuess { col: Col; mode: 'yesno' | 'contains'; match?: string; score: number }

function guessKind(kind: Kind, cols: Col[]): { i: number; mode: 'yesno' | 'contains'; match?: string } {
  const re = KIND_RE[kind];
  let top: KindGuess | null = null;
  for (const c of cols) {
    const headerHit = re.test(c.header);
    const known = c.values.filter((v) => yesNo(v) !== null).length;
    const yn = frac(known, c.values.length);
    // Count cells with a short item naming this kind, and remember the wording used.
    let hits = 0;
    const wording = new Map<string, number>();
    for (const v of c.values) {
      let hit = false;
      for (const it of items(v)) {
        const m = it.match(re);
        if (m) {
          hit = true;
          wording.set(m[0], (wording.get(m[0]) ?? 0) + 1);
        }
      }
      if (hit) hits++;
    }
    let cand: KindGuess | null = null;
    if (headerHit && (c.values.length === 0 || yn >= 0.8)) cand = { col: c, mode: 'yesno', score: 100 + yn };
    else if (hits >= 3 || (hits > 0 && frac(hits, c.values.length) >= 0.05)) {
      const word = [...wording].sort((a, b) => b[1] - a[1])[0][0];
      cand = { col: c, mode: 'contains', match: word.charAt(0).toUpperCase() + word.slice(1), score: 50 + frac(hits, c.values.length) };
    } else if (headerHit) cand = { col: c, mode: 'yesno', score: 10 + yn };
    if (cand && (!top || cand.score > top.score)) top = cand;
  }
  if (!top) return { i: -1, mode: 'yesno' };
  return top.mode === 'contains' ? { i: top.col.i, mode: 'contains', match: top.match } : { i: top.col.i, mode: 'yesno' };
}

/** Guess the mapping from header names and the values in each column. */
export function guessMapping(sheet: Sheet): ColumnMapping {
  const m = emptyMapping();
  const cols = columns(sheet);
  const used = new Set<number>();
  const take = (k: TextField, c: Col | null) => {
    if (!c) return;
    used.add(c.i);
    m.fields[k] = { column: sheet.headers[c.i], mode: 'text' };
  };
  const free = () => cols.filter((c) => !used.has(c.i));
  take('email', best(free(), scoreEmail, 4));
  take('name', best(free(), scoreName, 0));
  take('phone', best(free(), scorePhone, 0));
  take('institution', best(free(), scoreInstitution, 0));
  for (const k of KINDS) {
    const { i, mode, match } = guessKind(k, free());
    m.fields[k] = i < 0 ? { column: null, mode } : mode === 'contains' ? { column: sheet.headers[i], mode, match } : { column: sheet.headers[i], mode };
  }
  return m;
}

/**
 * Reuse the saved mapping for every field whose column still exists; guess the rest.
 * A field saved as "not mapped" stays unmapped when the file looks like the same form
 * (its saved name and email columns are present), so a deliberate choice sticks.
 */
export function reconcile(saved: ColumnMapping | null | undefined, sheet: Sheet): ColumnMapping {
  const guessed = guessMapping(sheet);
  if (!saved?.fields) return guessed;
  const has = (c: string | null | undefined): c is string => !!c && sheet.headers.includes(c);
  const sameForm = has(saved.fields.name?.column) && has(saved.fields.email?.column);
  const out = emptyMapping();
  for (const k of FIELD_KEYS) {
    const s = saved.fields[k];
    if (s && has(s.column)) out.fields[k] = { ...s };
    else if (s && s.column === null && sameForm) out.fields[k] = { ...s };
    else out.fields[k] = guessed.fields[k];
  }
  return out;
}

/** Whether name and email are both mapped to columns in this sheet. */
export function mappingReady(sheet: Sheet, m: ColumnMapping): boolean {
  const has = (k: FieldKey) => m.fields[k].column !== null && sheet.headers.includes(m.fields[k].column!);
  return has('name') && has('email');
}

// ---------- Rows ----------

export type InvalidKind = 'no_email' | 'bad_email' | 'no_name';
export interface InvalidRow { line: number; kind: InvalidKind; reason: string; name: string; email: string }
export interface RepeatRow { line: number; email: string; name: string; firstLine: number }
export type CheckedRow = ImportRow & { line: number };
export interface Checked {
  total: number; // non-blank rows in the file
  valid: CheckedRow[]; // first occurrence of each email
  invalid: InvalidRow[];
  repeats: RepeatRow[]; // same email again in this file (skipped)
  unclear: Partial<Record<Kind, number>>; // yes/no cells that were not understood
}

/** Apply a mapping to every row: validate, dedupe within the file, build ImportRows. */
export function checkRows(sheet: Sheet, m: ColumnMapping): Checked {
  const idx = (k: FieldKey) => {
    const col = m.fields[k]?.column;
    return col === null || col === undefined ? -1 : sheet.headers.indexOf(col);
  };
  const at = (r: SheetRow, i: number) => (i < 0 ? '' : r.cells[i] ?? '');
  const iName = idx('name');
  const iEmail = idx('email');
  const iPhone = idx('phone');
  const iInst = idx('institution');
  const regCols = KINDS.map((k) => [k, idx(k), m.fields[k]] as const).filter(([, i]) => i >= 0);

  const out: Checked = { total: sheet.rows.length, valid: [], invalid: [], repeats: [], unclear: {} };
  const firstLine = new Map<string, number>();
  for (const r of sheet.rows) {
    const name = at(r, iName).replace(/\s+/g, ' ');
    const rawEmail = at(r, iEmail);
    const email = normEmail(rawEmail);
    let bad: [InvalidKind, string] | null = null;
    if (!email) bad = ['no_email', name ? 'Missing email' : 'Missing name and email'];
    else if (!EMAIL_RE.test(email)) bad = ['bad_email', `Not an email address: "${rawEmail}"`];
    else if (!name) bad = ['no_name', 'Missing name'];
    if (bad) {
      out.invalid.push({ line: r.line, kind: bad[0], reason: bad[1], name, email: rawEmail });
      continue;
    }
    const prev = firstLine.get(email);
    if (prev !== undefined) {
      out.repeats.push({ line: r.line, email, name, firstLine: prev });
      continue;
    }
    firstLine.set(email, r.line);

    let regs = 0;
    for (const [k, i, f] of regCols) {
      const cell = at(r, i);
      if (cellFlag(cell, f)) regs |= KIND_BIT[k];
      else if (f.mode === 'yesno' && yesNo(cell) === null) out.unclear[k] = (out.unclear[k] ?? 0) + 1;
    }
    const raw: Record<string, string> = {};
    sheet.headers.forEach((h, i) => (raw[h] = r.cells[i]));
    const row: CheckedRow = { line: r.line, email, name, regs, raw };
    const phone = at(r, iPhone);
    const inst = at(r, iInst);
    if (phone) row.phone = phone;
    if (inst) row.institution = inst;
    out.valid.push(row);
  }
  return out;
}

/** Strip the line number before sending. */
export const toImportRow = ({ line: _line, ...row }: CheckedRow): ImportRow => row;

/** How many rows are registered for each kind. */
export function kindCounts(rows: { regs: number }[]): Record<Kind, number> {
  const out = { quiz: 0, conference: 0, breakfast: 0, lunch: 0, high_tea: 0 } as Record<Kind, number>;
  for (const r of rows) for (const k of KINDS) if (r.regs & KIND_BIT[k]) out[k]++;
  return out;
}

// ---------- Preview ----------

export interface Plan {
  total: number;
  already: number;
  fresh: CheckedRow[];
  invalid: InvalidRow[];
  repeats: RepeatRow[];
}

export function plan(c: Checked, existing: Iterable<string>): Plan {
  const ex = existing instanceof Set ? (existing as Set<string>) : new Set(existing);
  const fresh = c.valid.filter((r) => !ex.has(r.email));
  return { total: c.total, already: c.valid.length - fresh.length, fresh, invalid: c.invalid, repeats: c.repeats };
}

const plural = (n: number, one: string, many: string) => `${n.toLocaleString('en-IN')} ${n === 1 ? one : many}`;

const INVALID_TEXT: Record<InvalidKind, string> = { no_email: 'missing email', bad_email: 'bad email', no_name: 'missing name' };

/** "312 rows in file · 287 already imported · 25 new · 2 invalid (missing email)". `strong` marks the new count. */
export function summaryParts(p: Plan): { text: string; strong?: boolean }[] {
  const parts: { text: string; strong?: boolean }[] = [
    { text: plural(p.total, 'row in file', 'rows in file') },
    { text: `${p.already.toLocaleString('en-IN')} already imported` },
    { text: `${p.fresh.length.toLocaleString('en-IN')} new`, strong: true },
  ];
  if (p.invalid.length) {
    const by = new Map<InvalidKind, number>();
    for (const r of p.invalid) by.set(r.kind, (by.get(r.kind) ?? 0) + 1);
    const why =
      by.size === 1
        ? INVALID_TEXT[[...by.keys()][0]]
        : [...by].map(([k, n]) => `${n} ${INVALID_TEXT[k]}`).join(', ');
    parts.push({ text: `${p.invalid.length.toLocaleString('en-IN')} invalid (${why})` });
  }
  if (p.repeats.length) parts.push({ text: `${plural(p.repeats.length, 'repeated email', 'repeated emails')}` });
  return parts;
}

export const summaryText = (p: Plan) => summaryParts(p).map((x) => x.text).join(' · ');

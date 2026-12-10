// Excel import: reading the workbook, column mapping, value parsing, and turning rows into people
// matched against those already imported. Pure functions, no DOM, so they run in unit tests.
// SheetJS is passed in by the caller (it is loaded lazily).

import type * as XLSX from 'xlsx';
import { EMAIL_RE, KINDS, KIND_BIT, KIND_LABEL, clipRaw, fixEmail, fold, isKind, isMeal, nameKey, phoneKey, type Kind } from '../../shared/core';
import type { ColumnMapping, FieldKey, FieldMap, ImportRow, PersonRow, UploadReport } from '../../shared/api';

export const FIELD_KEYS: FieldKey[] = ['name', 'email', 'phone', 'institution', 'team', ...KINDS];
export const TEXT_FIELDS = ['name', 'email', 'phone', 'institution'] as const;
export type TextField = (typeof TEXT_FIELDS)[number];

export const FIELD_LABEL: Record<FieldKey, string> = {
  name: 'Name',
  email: 'Email',
  phone: 'Phone',
  institution: 'Institution',
  team: 'Team',
  ...KIND_LABEL,
};

export const isRegField = (k: FieldKey): k is Kind => isKind(k);

// ---------- Sheet ----------

export interface SheetRow {
  line: number; // row number in its sheet (1-based), for messages
  sheet: string; // the sheet it came from
  cells: string[];
}
export interface SheetPart { name: string; rows: number }
export interface Sheet {
  name: string;
  headers: string[];
  headerLine: number;
  rows: SheetRow[]; // blank rows dropped
  parts: SheetPart[]; // the sheets read, in workbook order
  skipped: string[]; // sheets left out: no name and email columns (a summary or index sheet)
}

type Xlsx = Pick<typeof XLSX, 'read' | 'utils'>;

/**
 * Read a workbook. Every sheet with a name and an email column is read, and their rows are put
 * together under one set of columns: a registration file is often split by event or by college,
 * and the same person can be listed in more than one sheet (checkRows counts them once).
 * Pass a string for CSV text, bytes for anything else.
 */
export function readWorkbook(X: Xlsx, data: ArrayBuffer | Uint8Array | string): Sheet {
  const wb = typeof data === 'string' ? X.read(data, { type: 'string' }) : X.read(data, { type: 'array' });
  const sheets: Sheet[] = [];
  for (const name of wb.SheetNames) {
    const ws = wb.Sheets[name];
    if (!ws || !ws['!ref']) continue;
    const first = X.utils.decode_range(ws['!ref']).s.r + 1;
    const aoa = X.utils.sheet_to_json<unknown[]>(ws, { header: 1, raw: false, defval: '', blankrows: true });
    const s = toSheet(aoa, first, name);
    if (s.headers.length) sheets.push(s);
  }
  return combine(sheets, wb.SheetNames[0] ?? '');
}

/** Put the sheets that list people together; the others are reported as skipped. */
export function combine(sheets: Sheet[], firstName = ''): Sheet {
  const withPeople = sheets.filter((s) => {
    const f = guessMapping(s).fields;
    return s.rows.length > 0 && f.name.column !== null && f.email.column !== null;
  });
  const use = withPeople.length ? withPeople : sheets.slice(0, 1);
  if (!use.length) return { name: firstName, headers: [], headerLine: 0, rows: [], parts: [], skipped: [] };
  const skipped = sheets.filter((s) => !use.includes(s)).map((s) => s.name);
  if (use.length === 1) return { ...use[0], skipped };

  const headers: string[] = [];
  for (const s of use) for (const h of s.headers) if (!headers.includes(h)) headers.push(h);
  const rows: SheetRow[] = [];
  for (const s of use) {
    const at = s.headers.map((h) => headers.indexOf(h));
    for (const r of s.rows) {
      const cells = headers.map(() => '');
      r.cells.forEach((c, i) => (cells[at[i]] = c));
      rows.push({ line: r.line, sheet: r.sheet, cells });
    }
  }
  return {
    name: use[0].name,
    headers,
    headerLine: use[0].headerLine,
    rows,
    parts: use.map((s) => ({ name: s.name, rows: s.rows.length })),
    skipped,
  };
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
  if (hi < 0) return { name, headers: [], headerLine: 0, rows: [], parts: [], skipped: [] };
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
    if (cells.some((c) => c !== '')) rows.push({ line: firstLine + i, sheet: name, cells });
  }
  return { name, headers, headerLine: firstLine + hi, rows, parts: [{ name, rows: rows.length }], skipped: [] };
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
  if (f.mode === 'all') return true;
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
  morning_tea: /\bmorning tea\b/,
  lunch: /\blunch\b/,
  // Evening tea: any tea that is not the morning one.
  high_tea: /\b(high tea|hi tea|evening tea|afternoon tea)\b|^(?!.*\bmorning\b).*\btea\b/,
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

/** How many different events a column's short items name. A column naming several ("Quiz + Conference") is the registration column. */
function kindsNamed(c: Col): number {
  return KINDS.filter((k) => c.values.some((v) => items(v).some((it) => KIND_RE[k].test(it)))).length;
}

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
      const several = kindsNamed(c) > 1 ? 1 : 0;
      cand = { col: c, mode: 'contains', match: word.charAt(0).toUpperCase() + word.slice(1), score: 50 + several + frac(hits, c.values.length) };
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
  const team = best(free(), (c) => (/\bteam\b/.test(c.header) && !/\b(captain|leader|lead)\b/.test(c.header) ? 5 : 0), 0);
  if (team) {
    used.add(team.i);
    m.fields.team = { column: sheet.headers[team.i], mode: 'text' };
  }
  for (const k of KINDS) {
    const { i, mode, match } = guessKind(k, free());
    if (i < 0) m.fields[k] = { column: null, mode: isMeal(k) ? 'all' : mode }; // meals come with the registration
    else m.fields[k] = mode === 'contains' ? { column: sheet.headers[i], mode, match } : { column: sheet.headers[i], mode };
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

// ---------- Rows -> people ----------

export interface InvalidRow { line: number; sheet: string; reason: string; name: string; email: string }
export interface RepeatRow { line: number; sheet: string; name: string; email: string; firstLine: number }
export interface FixedEmail { line: number; sheet: string; name: string; typed: string; email: string }
export interface NoEmail { line: number; sheet: string; name: string; typed: string }
export interface SharedEmail { email: string; names: string[] }
/** One person from the file: their first row, with the registrations of all their rows. */
export type CheckedRow = ImportRow & { line: number; sheet: string; nk: string; pk: string };
export interface Checked {
  total: number; // non-blank rows read
  valid: CheckedRow[]; // one per person, in file order
  invalid: InvalidRow[]; // rows left out
  repeats: RepeatRow[]; // the same person again in the same sheet (counted once)
  fixed: FixedEmail[]; // emails with an obvious typo, corrected
  noEmail: NoEmail[]; // people imported without a usable email
  shared: SharedEmail[]; // emails used by more than one person
  unclear: Partial<Record<Kind, number>>; // yes/no cells that were not understood
  uneven?: number; // teams made from rows in groups that are not full
}

const looksLikeEmail = (s: string) => s.includes('@') && fixEmail(s).email !== '';

/**
 * Apply a mapping to every row and work out who the people are.
 * - Rows with the same email and name (in any order, ignoring case and titles) are one person,
 *   whichever sheets they are in. Their registrations are combined.
 * - Different names on one email are different people: each gets their own pass.
 * - An obvious email typo is fixed ("gmail.con"). A row with no usable email is still imported,
 *   so the desk can find them, and matched to a row of the same name and phone if there is one.
 * - Rows without a name are left out (a name that is an email address joins that email's person).
 */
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
  const iTeam = m.fields.team?.mode === 'groups' ? -1 : idx('team');
  const regCols = KINDS.map((k) => [k, idx(k), m.fields[k]] as const).filter(([, i, f]) => i >= 0 || f?.mode === 'all');

  const out: Checked = { total: sheet.rows.length, valid: [], invalid: [], repeats: [], fixed: [], noEmail: [], shared: [], unclear: {} };

  interface Row {
    r: SheetRow; order: number; name: string; nk: string; typed: string; email: string; fixed: boolean; phone: string; pk: string; inst: string;
    team: string; regs: number;
  }
  const rows: Row[] = sheet.rows.map((r, order) => {
    let regs = 0;
    for (const [k, i, f] of regCols) {
      const cell = at(r, i);
      if (cellFlag(cell, f)) regs |= KIND_BIT[k];
      else if (f.mode === 'yesno' && yesNo(cell) === null) out.unclear[k] = (out.unclear[k] ?? 0) + 1;
    }
    let name = at(r, iName).replace(/\s+/g, ' ').slice(0, 200).trim();
    if (looksLikeEmail(name)) name = '';
    const typed = at(r, iEmail);
    const { email, fixed } = fixEmail(typed);
    const phone = at(r, iPhone).slice(0, 50).trim();
    return {
      r, order, name, nk: nameKey(name), typed, email, fixed, phone, pk: phoneKey(phone), inst: at(r, iInst).slice(0, 200).trim(),
      team: at(r, iTeam).slice(0, 100).trim(), regs,
    };
  });

  // repeatsIn: the sheet a repeat was first reported from. A sheet that copies another (one per
  // college, say) repeats the same people, and that is not worth reporting twice.
  interface Person { row: CheckedRow; order: number; seen: Map<string, number>; repeatsIn?: string }
  const people = new Map<string, Person>();
  const byEmail = new Map<string, Person[]>();
  const byNamePhone = new Map<string, Person>();

  const join = (p: Person, x: Row) => {
    p.row.regs |= x.regs;
    if (!p.row.phone && x.phone) p.row.phone = x.phone;
    if (!p.row.institution && x.inst) p.row.institution = x.inst;
    if (!p.row.team && x.team) p.row.team = x.team;
    const first = p.seen.get(x.r.sheet);
    if (first === undefined) p.seen.set(x.r.sheet, x.r.line);
    else if ((p.repeatsIn ??= x.r.sheet) === x.r.sheet) {
      out.repeats.push({ line: x.r.line, sheet: x.r.sheet, name: x.name || p.row.name, email: x.typed, firstLine: first });
    }
  };
  const add = (key: string, x: Row) => {
    const had = people.get(key);
    if (had) return join(had, x);
    const raw: Record<string, string> = {};
    sheet.headers.forEach((h, i) => (raw[h] = x.r.cells[i] ?? ''));
    const row: CheckedRow = { line: x.r.line, sheet: x.r.sheet, nk: x.nk, pk: x.pk, email: x.email, name: x.name, regs: x.regs, raw: clipRaw(raw) };
    if (x.phone) row.phone = x.phone;
    if (x.inst) row.institution = x.inst;
    if (x.team) row.team = x.team;
    const p: Person = { row, order: x.order, seen: new Map([[x.r.sheet, x.r.line]]) };
    people.set(key, p);
    if (x.email) byEmail.set(x.email, [...(byEmail.get(x.email) ?? []), p]);
    if (x.pk && !byNamePhone.has(`${x.nk}|${x.pk}`)) byNamePhone.set(`${x.nk}|${x.pk}`, p);
    if (x.fixed) out.fixed.push({ line: x.r.line, sheet: x.r.sheet, name: x.name, typed: x.typed, email: x.email });
    if (!x.email) out.noEmail.push({ line: x.r.line, sheet: x.r.sheet, name: x.name, typed: x.typed });
  };

  // People with an email first, so a row missing it can join them.
  for (const x of rows) if (x.nk && x.email) add(`${x.email}\n${x.nk}`, x);
  for (const x of rows) {
    if (!x.nk || x.email) continue;
    const twin = x.pk ? byNamePhone.get(`${x.nk}|${x.pk}`) : undefined;
    if (twin) join(twin, x);
    else add(`\n${x.nk}\n${x.pk}`, x);
  }
  for (const x of rows) {
    if (x.nk) continue;
    const same = x.email ? byEmail.get(x.email) : undefined;
    if (same?.length === 1) join(same[0], x);
    else if (x.name || x.typed || x.phone) out.invalid.push({ line: x.r.line, sheet: x.r.sheet, reason: 'Missing name', name: x.name, email: x.typed });
    else out.invalid.push({ line: x.r.line, sheet: x.r.sheet, reason: 'No name, email or phone', name: '', email: '' });
  }

  out.valid = [...people.values()].sort((a, b) => a.order - b.order).map((p) => p.row);
  const tm = m.fields.team;
  if (tm?.mode === 'groups') out.uneven = groupTeams(out.valid, sheet, tm.size ?? 3);
  for (const [email, list] of byEmail) if (list.length > 1) out.shared.push({ email, names: list.map((p) => p.row.name) });
  out.repeats.sort((a, b) => sheet.parts.findIndex((s) => s.name === a.sheet) - sheet.parts.findIndex((s) => s.name === b.sheet) || a.line - b.line);
  return out;
}

/**
 * Teams from row order: the quiz participants, in sheet order, every `size` of them one team. A
 * sheet lists each team's members one after another, so the groups also break where the college or
 * a category column (Quiz Category) changes. Returns how many teams came out smaller than `size`.
 */
export function groupTeams(people: CheckedRow[], sheet: Pick<Sheet, 'headers'>, size: number): number {
  const cats = sheet.headers.filter((h) => /categor/i.test(h));
  const key = (r: CheckedRow) => [r.institution ?? '', ...cats.map((c) => r.raw[c] ?? '')].join('\u0001');
  let n = 0;
  let uneven = 0;
  let run = '';
  let inTeam = 0;
  for (const r of people) {
    if (!(r.regs & KIND_BIT.quiz)) continue;
    const k = key(r);
    if (k !== run || inTeam === size) {
      if (inTeam && inTeam < size) uneven++;
      run = k;
      inTeam = 0;
      n++;
    }
    inTeam++;
    r.team = `Team ${n}`;
  }
  if (inTeam && inTeam < size) uneven++;
  return uneven;
}

/** Whether the quiz rows read as teams of `size` (every group full, at least two teams). */
export function looksLikeTeams(sheet: Sheet, m: ColumnMapping, size = 3): boolean {
  const trial: ColumnMapping = { fields: { ...m.fields, team: { column: null, mode: 'groups', size } } };
  const c = checkRows(sheet, trial);
  const teams = new Set(c.valid.map((r) => r.team).filter(Boolean));
  return teams.size >= 2 && c.uneven === 0;
}

/** The teams in a set of rows, in order: label, college and members. */
export function teamList(rows: CheckedRow[]): { team: string; college: string; members: string[] }[] {
  const out = new Map<string, { team: string; college: string; members: string[] }>();
  for (const r of rows) {
    if (!r.team) continue;
    const t = out.get(r.team) ?? { team: r.team, college: r.institution ?? '', members: [] };
    t.members.push(r.name);
    out.set(r.team, t);
  }
  return [...out.values()];
}

/** Strip the matching fields before sending. */
export const toImportRow = ({ line: _l, sheet: _s, nk: _n, pk: _p, ...row }: CheckedRow): ImportRow => row;

/** How many rows are registered for each kind. */
export function kindCounts(rows: { regs: number }[]): Record<Kind, number> {
  const out = Object.fromEntries(KINDS.map((k) => [k, 0])) as Record<Kind, number>;
  for (const r of rows) for (const k of KINDS) if (r.regs & KIND_BIT[k]) out[k]++;
  return out;
}

// ---------- Matching against the people already imported ----------

export interface Existing {
  id: number; email: string; name: string; phone: string; institution: string; regs: number;
  raw: Record<string, string>; nk: string; pk: string;
  byHand: boolean; // added on the dashboard: not expected in the sheet
  team: string;
}
export type ChangeKind = 'name' | 'email' | 'phone' | 'institution' | 'team' | 'regs' | 'details';
export interface Change { id: number; row: CheckedRow; before: Existing; what: ChangeKind[] }

export interface Plan {
  total: number; // rows read
  people: number; // people in the file
  same: number; // already imported and unchanged
  fresh: CheckedRow[]; // to add
  changes: Change[]; // to update
  sameRows: CheckedRow[]; // already imported and unchanged
  missing: Existing[]; // imported earlier but not in this file (kept)
  invalid: InvalidRow[];
  repeats: RepeatRow[];
  fixed: FixedEmail[];
  noEmail: NoEmail[];
  shared: SharedEmail[];
}

export function toExisting([id, email, name, phone, institution, regs, raw, byHand, team]: PersonRow): Existing {
  let obj: Record<string, string> = {};
  try {
    const v = JSON.parse(raw) as unknown;
    if (v && typeof v === 'object') obj = v as Record<string, string>;
  } catch {
    /* keep {} */
  }
  return { id, email, name, phone, institution, regs, raw: obj, nk: nameKey(name), pk: phoneKey(phone), byHand: !!byHand, team: team ?? '' };
}

function sameRaw(a: Record<string, string>, b: Record<string, string>): boolean {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => b[k] === a[k]);
}

const shareAWord = (a: string, b: string) => {
  const w = new Set(a.split(' '));
  return b.split(' ').some((x) => x && w.has(x));
};

/**
 * Who in the file is already imported. A person matches someone imported earlier with
 * 1. the same email and name; else
 * 2. the same email, when it is the only person on that email on both sides, the names share
 *    a word and the phones do not differ (a corrected name); else
 * 3. the same name and phone, or the same name and college for someone imported without an
 *    email (a corrected email).
 */
export function plan(c: Checked, existing: PersonRow[]): Plan {
  const ex = existing.map(toExisting);
  const group = <K>(list: Existing[], key: (e: Existing) => K | '') => {
    const m = new Map<K, Existing[]>();
    for (const e of list) {
      const k = key(e);
      if (k !== '') m.set(k as K, [...(m.get(k as K) ?? []), e]);
    }
    return m;
  };
  const exByEmail = group(ex, (e) => e.email);
  const exByName = group(ex, (e) => e.nk);
  const fileByEmail = new Map<string, number>();
  for (const r of c.valid) if (r.email) fileByEmail.set(r.email, (fileByEmail.get(r.email) ?? 0) + 1);

  const taken = new Set<number>();
  const found = new Map<CheckedRow, Existing>();
  const take = (r: CheckedRow, e: Existing | undefined) => {
    if (!e) return;
    taken.add(e.id);
    found.set(r, e);
  };
  const free = (list: Existing[] | undefined) => (list ?? []).filter((e) => !taken.has(e.id));

  for (const r of c.valid) if (r.email) take(r, free(exByEmail.get(r.email)).find((e) => e.nk === r.nk));
  for (const r of c.valid) {
    if (found.has(r) || !r.email || fileByEmail.get(r.email) !== 1 || exByEmail.get(r.email)?.length !== 1) continue;
    const e = free(exByEmail.get(r.email))[0];
    if (e && shareAWord(e.nk, r.nk) && (!e.pk || !r.pk || e.pk === r.pk)) take(r, e);
  }
  for (const r of c.valid) {
    if (found.has(r)) continue;
    const cands = free(exByName.get(r.nk)).filter((e) => (r.pk && e.pk === r.pk) || (!e.email && e.institution === (r.institution ?? '')));
    if (cands.length === 1) take(r, cands[0]);
  }

  const fresh: CheckedRow[] = [];
  const changes: Change[] = [];
  const sameRows: CheckedRow[] = [];
  let same = 0;
  for (const r of c.valid) {
    const e = found.get(r);
    if (!e) {
      fresh.push(r);
      continue;
    }
    const what: ChangeKind[] = [];
    if (r.name !== e.name) what.push('name');
    if (r.email !== e.email) what.push('email');
    if ((r.phone ?? '') !== e.phone) what.push('phone');
    if ((r.institution ?? '') !== e.institution) what.push('institution');
    if ((r.team ?? '') !== e.team) what.push('team');
    if (r.regs !== e.regs) what.push('regs');
    if (!sameRaw(r.raw, e.raw)) what.push('details');
    if (what.length) changes.push({ id: e.id, row: r, before: e, what });
    else {
      same++;
      sameRows.push(r);
    }
  }
  return {
    total: c.total,
    people: c.valid.length,
    same,
    fresh,
    changes,
    sameRows,
    // People added by hand are not expected in the sheet; if the sheet has them now, they match above.
    missing: ex.filter((e) => !taken.has(e.id) && !e.byHand),
    invalid: c.invalid,
    repeats: c.repeats,
    fixed: c.fixed,
    noEmail: c.noEmail,
    shared: c.shared,
  };
}

const plural = (n: number, one: string, many: string) => `${n.toLocaleString('en-IN')} ${n === 1 ? one : many}`;

/** "327 people in the file · 310 unchanged · 12 new · 5 to update · 2 rows left out". `strong` marks what will happen. */
export function summaryParts(p: Plan): { text: string; strong?: boolean }[] {
  const parts: { text: string; strong?: boolean }[] = [
    { text: `${plural(p.people, 'person', 'people')} in the file` },
    { text: `${p.same.toLocaleString('en-IN')} unchanged` },
    { text: `${p.fresh.length.toLocaleString('en-IN')} new`, strong: true },
    { text: `${p.changes.length.toLocaleString('en-IN')} to update`, strong: p.changes.length > 0 },
  ];
  if (p.invalid.length) parts.push({ text: `${plural(p.invalid.length, 'row', 'rows')} left out` });
  return parts;
}

export const summaryText = (p: Plan) => summaryParts(p).map((x) => x.text).join(' · ');

/**
 * What changes for one person, in words: "Email: a@x.com → b@x.com", "Registrations: + Quiz".
 * Columns in `mapped` are already described by the lines above, so other columns list only the rest.
 */
export function describeChange(ch: Change, mapped: ReadonlySet<string> = new Set()): string[] {
  const { row: r, before: b } = ch;
  const arrow = (from: string, to: string) => `${from || 'none'} → ${to || 'none'}`;
  const lines = ch.what.map((w): string => {
    switch (w) {
      case 'name': return `Name: ${arrow(b.name, r.name)}`;
      case 'email': return `Email: ${arrow(b.email, r.email)}`;
      case 'phone': return `Phone: ${arrow(b.phone, r.phone ?? '')}`;
      case 'institution': return `College: ${arrow(b.institution, r.institution ?? '')}`;
      case 'team': return `Team: ${arrow(b.team, r.team ?? '')}`;
      case 'regs': {
        const add = KINDS.filter((k) => r.regs & KIND_BIT[k] && !(b.regs & KIND_BIT[k])).map((k) => `+ ${KIND_LABEL[k]}`);
        const del = KINDS.filter((k) => b.regs & KIND_BIT[k] && !(r.regs & KIND_BIT[k])).map((k) => `− ${KIND_LABEL[k]}`);
        return `Registrations: ${[...add, ...del].join(', ')}`;
      }
      case 'details': {
        const keys = [...new Set([...Object.keys(r.raw), ...Object.keys(b.raw)])].filter((k) => (r.raw[k] ?? '') !== (b.raw[k] ?? '') && !mapped.has(k));
        if (!keys.length) return '';
        return keys.length === 1 ? `${keys[0]}: ${arrow(b.raw[keys[0]] ?? '', r.raw[keys[0]] ?? '')}` : `Other columns: ${keys.join(', ')}`;
      }
    }
  });
  return lines.filter(Boolean);
}

/** The columns a mapping reads. */
export const mappedColumns = (m: ColumnMapping): Set<string> =>
  new Set(Object.values(m.fields).map((f) => f.column).filter((c): c is string => !!c));

/**
 * The preview as plain data: shown before importing, and saved with the upload so the upload log
 * can show it again. Lists longer than `cap` are cut (and `cut` is set).
 */
export function toReport(p: Plan, s: Sheet, m: ColumnMapping, cap = 500): UploadReport {
  const at = new Map(s.rows.map((x, i) => [`${x.sheet}\u0001${x.line}`, i]));
  const order = (r: CheckedRow) => at.get(`${r.sheet}\u0001${r.line}`) ?? 0;
  const where = (sheet: string, line: number) => (s.parts.length > 1 ? `${sheet}, row ${line}` : `Row ${line}`);
  const cols = mappedColumns(m);
  let cut = false;
  const clip = <T>(list: T[]): T[] => {
    if (list.length <= cap) return list;
    cut = true;
    return list.slice(0, cap);
  };
  const counts = kindCounts(p.fresh);
  const perEvent: UploadReport['perEvent'] = {};
  for (const k of KINDS) if (counts[k]) perEvent[k] = counts[k];
  const report: UploadReport = {
    sheets: s.parts.map((x) => ({ name: x.name, rows: x.rows })),
    skipped: s.skipped,
    people: p.people,
    fresh: p.fresh.length,
    updated: p.changes.length,
    same: p.same,
    leftOut: p.invalid.length,
    perEvent,
    fixed: clip(p.fixed.map((f) => ({ where: where(f.sheet, f.line), name: f.name, typed: f.typed, email: f.email }))),
    noEmail: clip(p.noEmail.map((x) => ({ where: where(x.sheet, x.line), name: x.name, typed: x.typed }))),
    shared: clip(p.shared),
    repeats: clip(p.repeats.map((r) => ({ where: where(r.sheet, r.line), name: r.name, email: r.email, first: r.firstLine }))),
    invalid: clip(p.invalid.map((r) => ({ where: where(r.sheet, r.line), name: r.name, email: r.email, reason: r.reason }))),
    changes: clip(p.changes.map((ch) => ({ id: ch.id, name: ch.row.name, lines: describeChange(ch, cols) }))),
    missing: clip(p.missing.map((e) => ({ id: e.id, name: e.name, email: e.email }))),
  };
  const teams = teamList([...p.fresh, ...p.changes.map((ch) => ch.row), ...p.sameRows].sort((a, b) => order(a) - order(b)));
  if (teams.length) report.teams = clip(teams);
  if (cut) report.cut = true;
  return report;
}

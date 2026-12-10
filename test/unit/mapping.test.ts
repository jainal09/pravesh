import { describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import {
  checkRows,
  colName,
  containsItem,
  describeChange,
  emptyMapping,
  looksLikeTeams,
  mappedColumns,
  teamList,
  toReport,
  guessMapping,
  kindCounts,
  mappingReady,
  plan,
  readWorkbook,
  reconcile,
  summaryText,
  toImportRow,
  toSheet,
  yesNo,
} from '../../src/client/admin/mapping';
import { KIND_BIT, fixEmail, nameKey, phoneKey } from '../../src/shared/core';
import type { ColumnMapping, PersonRow } from '../../src/shared/api';

const FORMS_HEADERS = [
  'Timestamp',
  'Email Address',
  'Full Name',
  'Phone Number',
  'College / Institution',
  'Year',
  'Which events will you attend?',
  'Meals required',
  'Anything we should know? (dietary needs, accessibility)',
];

function formsSheet() {
  return toSheet([
    FORMS_HEADERS,
    ['11/1/2026 10:16:03', 'riya.shah@gmail.com', 'Riya Shah', '9825012345', 'Bhaikaka University', '1st year', 'Quiz, Conference', 'Breakfast, Lunch, High Tea', ''],
    ['11/1/2026 10:20:00', 'Arjun.Patel@Gmail.com ', 'Arjun  Patel', '+91 9898989898', 'Nirma University', 'Intern', 'Conference', 'Lunch, High Tea', 'I will skip lunch on day 2 because of a class'],
    ['11/1/2026 10:22:00', '', 'No Email Person', '', '', '', 'Quiz', '', ''],
    ['', '', '', '', '', '', '', '', ''],
    ['11/1/2026 10:25:00', 'riya.shah@gmail.com', 'Riya Shah', '9825012345', 'Bhaikaka University', '1st year', 'Quiz', '', 'Submitted twice'],
    ['11/1/2026 10:30:00', 'meera.iyer@outlook.com', 'Meera Iyer', '', 'Gujarat University', 'PG resident', 'Quiz', 'Breakfast', 'Vegetarian'],
    ['11/1/2026 10:31:00', 'not-an-email', 'Bad Address', '', '', '', 'Conference', 'Lunch', ''],
    ['11/1/2026 10:32:00', 'nameless@gmail.com', '', '', '', '', 'Conference', 'Lunch', ''],
  ]);
}

describe('yesNo', () => {
  it.each([
    ['Yes', true], ['yes', true], ['Y', true], ['TRUE', true], ['true', true], ['1', true], ['checked', true],
    ['✓', true], ['✔', true], ['x', true], ['X', true], ['Yes, I will attend', true],
    ['No', false], ['FALSE', false], ['0', false], ['', false], ['  ', false], ['-', false], ['No thanks', false],
  ])('%j -> %j', (cell, want) => expect(yesNo(cell)).toBe(want));

  it('returns null for text it does not understand', () => {
    expect(yesNo('Maybe')).toBeNull();
    expect(yesNo('Veg')).toBeNull();
  });
});

describe('containsItem', () => {
  it('finds an item in a checkbox list, ignoring case and punctuation', () => {
    expect(containsItem('Quiz, Conference', 'Quiz')).toBe(true);
    expect(containsItem('Quiz, Conference', 'conference')).toBe(true);
    expect(containsItem('Conference', 'Quiz')).toBe(false);
    expect(containsItem('Breakfast, Lunch, High-Tea', 'High tea')).toBe(true);
    expect(containsItem('Breakfast, Lunch, High Tea', 'Tea')).toBe(true);
  });
  it('matches whole words only', () => {
    expect(containsItem('Quizzes', 'Quiz')).toBe(false);
    expect(containsItem('Team lunch', 'Tea')).toBe(false);
  });
  it('blank match never matches', () => {
    expect(containsItem('Quiz', '')).toBe(false);
    expect(containsItem('Quiz', '  ')).toBe(false);
  });
});

describe('toSheet', () => {
  it('names blank headers, dedupes repeated ones and drops blank rows', () => {
    const s = toSheet(
      [
        [],
        ['Name', '', 'Name', 'Email'],
        ['A', 'x', 'B', 'a@b.co'],
        ['', '', '', ''],
        ['C', '', '', 'c@d.co', 'extra'],
      ],
      3,
    );
    expect(s.headers).toEqual(['Name', 'Column B', 'Name (2)', 'Email', 'Column E']);
    expect(s.headerLine).toBe(4);
    expect(s.rows.map((r) => r.line)).toEqual([5, 7]);
    expect(s.rows[1].cells).toEqual(['C', '', '', 'c@d.co', 'extra']);
  });
  it('colName', () => {
    expect([0, 25, 26, 27, 701, 702].map(colName)).toEqual(['A', 'Z', 'AA', 'AB', 'ZZ', 'AAA']);
  });
});

describe('guessMapping', () => {
  it('maps Google Forms headers and checkbox-list columns', () => {
    const m = guessMapping(formsSheet()).fields;
    expect(m.email).toEqual({ column: 'Email Address', mode: 'text' });
    expect(m.name).toEqual({ column: 'Full Name', mode: 'text' });
    expect(m.phone).toEqual({ column: 'Phone Number', mode: 'text' });
    expect(m.institution).toEqual({ column: 'College / Institution', mode: 'text' });
    expect(m.quiz).toEqual({ column: 'Which events will you attend?', mode: 'contains', match: 'Quiz' });
    expect(m.conference).toEqual({ column: 'Which events will you attend?', mode: 'contains', match: 'Conference' });
    expect(m.breakfast).toEqual({ column: 'Meals required', mode: 'contains', match: 'Breakfast' });
    expect(m.lunch).toEqual({ column: 'Meals required', mode: 'contains', match: 'Lunch' });
    expect(m.high_tea).toEqual({ column: 'Meals required', mode: 'contains', match: 'High tea' });
  });

  it('maps one Yes/No column per event', () => {
    const s = toSheet([
      ['Name of the Participant', 'E-mail ID', 'Mobile No.', 'Name of College', 'Quiz', 'Conference', 'Breakfast', 'Lunch', 'Hi-Tea'],
      ['Riya Shah', 'riya@x.in', '98250 12345', 'PSMC', 'Yes', 'No', 'TRUE', 'TRUE', 'FALSE'],
      ['Arjun Patel', 'arjun@x.in', '9898989898', 'CHARUSAT', 'No', 'Yes', '', 'TRUE', 'TRUE'],
    ]);
    const m = guessMapping(s).fields;
    expect(m.name.column).toBe('Name of the Participant');
    expect(m.email.column).toBe('E-mail ID');
    expect(m.phone.column).toBe('Mobile No.');
    expect(m.institution.column).toBe('Name of College');
    expect(m.quiz).toEqual({ column: 'Quiz', mode: 'yesno' });
    expect(m.conference).toEqual({ column: 'Conference', mode: 'yesno' });
    expect(m.breakfast).toEqual({ column: 'Breakfast', mode: 'yesno' });
    expect(m.lunch).toEqual({ column: 'Lunch', mode: 'yesno' });
    expect(m.high_tea).toEqual({ column: 'Hi-Tea', mode: 'yesno' });
  });

  it('finds the email column by its values when the header is unhelpful', () => {
    const s = toSheet([
      ['Name', 'Contact'],
      ['Riya', 'riya@x.in'],
      ['Arjun', 'arjun@x.in'],
    ]);
    const m = guessMapping(s).fields;
    expect(m.email.column).toBe('Contact');
    expect(m.name.column).toBe('Name');
    expect(m.phone.column).toBeNull();
  });

  it('does not take a free-text column that only mentions a meal in sentences', () => {
    const s = toSheet([
      ['Email', 'Name', 'Comments'],
      ['a@x.in', 'A', 'I will skip lunch on day 2 because of a class'],
      ['b@x.in', 'B', 'Please arrange a vegetarian lunch for my whole group'],
      ['c@x.in', 'C', ''],
    ]);
    expect(guessMapping(s).fields.lunch.column).toBeNull();
  });

  it('leaves unknown events unmapped', () => {
    const s = toSheet([
      ['Email', 'Name'],
      ['a@x.in', 'A'],
    ]);
    const m = guessMapping(s).fields;
    expect(m.quiz.column).toBeNull();
    expect(m.lunch.column).toBeNull();
  });
});

describe('reconcile', () => {
  it('reuses the saved mapping when its columns exist, guesses the rest', () => {
    const sheet = formsSheet();
    const saved: ColumnMapping = emptyMapping();
    saved.fields.name = { column: 'Full Name', mode: 'text' };
    saved.fields.email = { column: 'Email Address', mode: 'text' };
    saved.fields.quiz = { column: 'Which events will you attend?', mode: 'contains', match: 'Quiz round' };
    saved.fields.lunch = { column: 'Old lunch column', mode: 'yesno' };
    const m = reconcile(saved, sheet).fields;
    expect(m.quiz.match).toBe('Quiz round');
    expect(m.lunch).toEqual({ column: 'Meals required', mode: 'contains', match: 'Lunch' });
    expect(m.phone.column).toBeNull(); // saved as unmapped for the same form: keep the admin's choice
  });

  it('guesses unmapped fields when the saved mapping is from another form', () => {
    const saved: ColumnMapping = emptyMapping();
    saved.fields.name = { column: 'Name', mode: 'text' };
    saved.fields.email = { column: 'Email', mode: 'text' };
    const m = reconcile(saved, formsSheet()).fields;
    expect(m.name.column).toBe('Full Name');
    expect(m.phone.column).toBe('Phone Number');
  });

  it('falls back to a guess without a saved mapping', () => {
    expect(reconcile(null, formsSheet())).toEqual(guessMapping(formsSheet()));
  });
});

describe('checkRows', () => {
  const sheet = formsSheet();
  const m = guessMapping(sheet);
  const c = checkRows(sheet, m);

  it('counts non-blank rows', () => {
    expect(c.total).toBe(7);
  });

  it('leaves out rows without a name, with their spreadsheet row number', () => {
    expect(c.invalid.map((r) => [r.line, r.reason])).toEqual([[9, 'Missing name']]);
  });

  it('imports people without a usable email, so the desk can still find them', () => {
    expect(c.noEmail.map((r) => [r.line, r.name, r.typed])).toEqual([
      [4, 'No Email Person', ''],
      [8, 'Bad Address', 'not-an-email'],
    ]);
  });

  it('counts a person listed twice once, and combines their registrations', () => {
    expect(c.repeats).toEqual([{ line: 6, sheet: '', email: 'riya.shah@gmail.com', name: 'Riya Shah', firstLine: 2 }]);
    expect(c.valid.map((r) => r.email)).toEqual(['riya.shah@gmail.com', 'arjun.patel@gmail.com', '', 'meera.iyer@outlook.com', '']);
  });

  it('normalizes email and name, builds the registration mask and raw row', () => {
    const arjun = c.valid[1];
    expect(arjun.name).toBe('Arjun Patel');
    expect(arjun.phone).toBe('+91 9898989898');
    expect(arjun.institution).toBe('Nirma University');
    // Morning tea has no column in this sheet, so like any such meal it comes with the registration.
    expect(arjun.regs).toBe(KIND_BIT.conference | KIND_BIT.lunch | KIND_BIT.high_tea | KIND_BIT.morning_tea);
    expect(arjun.raw['Email Address']).toBe('Arjun.Patel@Gmail.com');
    expect(Object.keys(arjun.raw)).toEqual(FORMS_HEADERS);
    expect(c.valid[0].regs).toBe(63);
    expect(c.valid[3].regs).toBe(KIND_BIT.quiz | KIND_BIT.breakfast | KIND_BIT.morning_tea);
    expect(c.valid[3].phone).toBeUndefined();
  });

  it('counts registrations per event', () => {
    expect(kindCounts(c.valid)).toEqual({ quiz: 3, conference: 3, breakfast: 2, morning_tea: 5, lunch: 3, high_tea: 2 });
  });

  it('gives each name on a shared email their own pass', () => {
    const s = toSheet([
      ['Email', 'Name'],
      ['captain@x.in', 'Dr. Kavya Shah (PT)'],
      ['captain@x.in', 'Rohan Mehta'],
      ['CAPTAIN@x.in', 'shah kavya'], // the captain again: case, titles and word order do not matter
      ['captain@x.in', 'captain@x.in'], // a name that is an email joins that email's person, but there are two
    ]);
    const r = checkRows(s, guessMapping(s));
    expect(r.valid.map((x) => x.name)).toEqual(['Dr. Kavya Shah (PT)', 'Rohan Mehta']);
    expect(r.shared).toEqual([{ email: 'captain@x.in', names: ['Dr. Kavya Shah (PT)', 'Rohan Mehta'] }]);
    expect(r.repeats.map((x) => x.line)).toEqual([4]);
    expect(r.invalid.map((x) => x.line)).toEqual([5]);
  });

  it('fixes obvious email typos and says so', () => {
    const s = toSheet([
      ['Email', 'Name'],
      ['a.one@gmail.con', 'A One'],
      ['b.two@ gamil.com', 'B Two'],
      ['c.three@gmail', 'C Three'],
      ['d.four@gmail .com', 'D Four'],
      ['e.five@gmail com', 'E Five'],
      ['f.six@gmail.com', 'F Six'],
    ]);
    const r = checkRows(s, guessMapping(s));
    expect(r.valid.map((x) => x.email)).toEqual([
      'a.one@gmail.com', 'b.two@gmail.com', 'c.three@gmail.com', 'd.four@gmail.com', 'e.five@gmail.com', 'f.six@gmail.com',
    ]);
    expect(r.fixed.map((x) => x.line)).toEqual([2, 3, 4, 5, 6]);
  });

  it('joins a row missing the email to the same name and phone', () => {
    const s = toSheet([
      ['Email', 'Name', 'Phone', 'Events'],
      ['', 'Riya Shah', '98250 12345', 'Quiz'],
      ['riya@x.in', 'Riya Shah', '+91 9825012345', 'Conference'],
    ]);
    const r = checkRows(s, guessMapping(s));
    expect(r.valid).toHaveLength(1);
    expect(r.valid[0]).toMatchObject({ email: 'riya@x.in', regs: KIND_BIT.quiz | KIND_BIT.conference | 60 });
    expect(r.noEmail).toEqual([]);
  });

  it('counts yes/no cells it could not read', () => {
    const s = toSheet([
      ['Email', 'Name', 'Lunch'],
      ['a@x.in', 'A', 'Yes'],
      ['b@x.in', 'B', 'Veg'],
      ['c@x.in', 'C', ''],
    ]);
    const r = checkRows(s, guessMapping(s));
    expect(r.unclear).toEqual({ lunch: 1 });
    expect(r.valid.map((x) => x.regs & KIND_BIT.lunch)).toEqual([KIND_BIT.lunch, 0, 0]);
  });

  it('toImportRow drops the matching fields', () => {
    expect(Object.keys(toImportRow(c.valid[0])).sort()).toEqual(['email', 'institution', 'name', 'phone', 'raw', 'regs']);
  });

  it('mappingReady needs name and email', () => {
    expect(mappingReady(sheet, m)).toBe(true);
    expect(mappingReady(sheet, emptyMapping())).toBe(false);
  });
});

/** Everyone in `c`, as the server would list them after importing. */
const asImported = (c: ReturnType<typeof checkRows>): PersonRow[] =>
  c.valid.map((r, i) => [i + 1, r.email, r.name, r.phone ?? '', r.institution ?? '', r.regs, JSON.stringify(r.raw)]);

describe('plan and summary', () => {
  const sheet = formsSheet();
  const c = checkRows(sheet, guessMapping(sheet));

  it('adds everyone the first time', () => {
    const p = plan(c, []);
    expect(p.fresh).toHaveLength(5);
    expect(summaryText(p)).toBe('5 people in the file · 0 unchanged · 5 new · 0 to update · 1 row left out');
  });

  it('changes nothing when the same file is uploaded again', () => {
    const p = plan(c, asImported(c));
    expect(p).toMatchObject({ same: 5, fresh: [], changes: [], missing: [] });
    expect(summaryText(p)).toBe('5 people in the file · 5 unchanged · 0 new · 0 to update · 1 row left out');
  });

  it('updates people whose row changed, and keeps people no longer in the file', () => {
    const before = asImported(c);
    before[0][2] = 'Riya Sha'; // name corrected in the sheet since
    before[1][5] = KIND_BIT.conference; // Arjun since added lunch and high tea
    before[3][1] = ''; // Meera's email was missing before
    before[3][3] = '';
    before.push([9, 'gone@x.in', 'Gone Person', '', '', 0, '{}']);
    const p = plan(c, before);
    expect(p.changes.map((ch) => [ch.id, ch.what])).toEqual([
      [1, ['name']],
      [2, ['regs']],
      [4, ['email']],
    ]);
    expect(describeChange(p.changes[0])).toEqual(['Name: Riya Sha → Riya Shah']);
    expect(describeChange(p.changes[1])).toEqual(['Registrations: + Morning tea, + Lunch, + Evening tea']);
    expect(describeChange(p.changes[2])).toEqual(['Email: none → meera.iyer@outlook.com']);
    expect(p.missing.map((e) => e.id)).toEqual([9]);
    expect(summaryText(p)).toBe('5 people in the file · 2 unchanged · 0 new · 3 to update · 1 row left out');
  });

  it('describes other columns only when the lines above do not', () => {
    const before = asImported(c);
    const raw = JSON.parse(before[1][6]) as Record<string, string>;
    before[1][5] = KIND_BIT.conference;
    before[1][6] = JSON.stringify({ ...raw, 'Meals required': '', Year: 'PG' });
    const [ch] = plan(c, before).changes;
    expect(describeChange(ch, mappedColumns(guessMapping(sheet)))).toEqual(['Registrations: + Morning tea, + Lunch, + Evening tea', 'Year: PG → Intern']);
    expect(describeChange(ch)).toEqual(['Registrations: + Morning tea, + Lunch, + Evening tea', 'Other columns: Year, Meals required']);
  });

  it('matches a corrected email by name and phone', () => {
    const before = asImported(c);
    before[1][1] = 'arjun.patel@gmail.con';
    const p = plan(c, before);
    expect(p.changes.map((ch) => [ch.id, ch.what])).toEqual([[2, ['email']]]);
  });

  it('does not take someone else on the same email for a name correction', () => {
    const s = toSheet([['Email', 'Name', 'Phone'], ['team@x.in', 'Neha Joshi', '9000000002']]);
    const one = checkRows(s, guessMapping(s));
    const p = plan(one, [[1, 'team@x.in', 'Karan Desai', '9000000001', '', 28, '{}']]);
    expect(p.fresh.map((r) => r.name)).toEqual(['Neha Joshi']);
    expect(p.missing.map((e) => e.name)).toEqual(['Karan Desai']);
  });
});

/** A registration workbook the way the organisers keep it: an index, one sheet per registration
 *  type, and the same people again split by college. Names are made up. */
function organiserWorkbook(): ArrayBuffer {
  const head = ['Registration Number', 'Registration Type', 'Quiz Category', 'Participant Name', 'Batch', 'College Name', 'Contact Number', 'Email Address', 'Signature'];
  const conf = [
    ['', 'Only Conference', '', 'Asha Verma', '', 'North College', '9000000001', 'asha.v@gmail.com', ''],
    ['', 'Only Conference', '', 'asha verma', '', 'North College', '9000000001', 'asha.v@gmail.com', ''],
    ['', 'Only Conference', '', 'Dev Rana', '', 'South College', '90000 00002', 'devrana@gamil.com', ''],
  ];
  const quiz = [
    ['', 'Quiz + Conference', 'Junior Quiz', 'Isha Kapoor', 'IV BPT', 'North College', '9000000003', 'team.north@gmail.com', ''],
    ['', 'Quiz + Conference', 'Junior Quiz', 'Kabir Sethi', 'IV BPT', 'North College', '9000000004', 'team.north@gmail.com', ''],
    ['', 'Quiz + Conference', 'Senior Quiz', 'Dr. Meher Ali (PT)', 'II MPT', 'South College', '+91 90000 00005', 'meherali', ''],
  ];
  const wb = XLSX.utils.book_new();
  const add = (name: string, rows: string[][]) => XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), name);
  add('College Index', [['Sheet Name', 'College Name', 'Participant Count'], ['College 01', 'North College', '4'], ['College 02', 'South College', '2']]);
  add('Only Conference', [head, ...conf]);
  add('Quiz + Conference', [head, ...quiz]);
  add('College 01', [head, conf[0], conf[1], quiz[0], quiz[1]]);
  add('College 02', [head, conf[2], quiz[2]]);
  return XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
}

describe('the organisers’ registration workbook', () => {
  const s = readWorkbook(XLSX, organiserWorkbook());
  const m = reconcile(null, s);
  const c = checkRows(s, m);

  it('reads every sheet that lists people and leaves out the index', () => {
    expect(s.parts.map((p) => [p.name, p.rows])).toEqual([
      ['Only Conference', 3], ['Quiz + Conference', 3], ['College 01', 4], ['College 02', 2],
    ]);
    expect(s.skipped).toEqual(['College Index']);
    expect(s.rows[0]).toMatchObject({ sheet: 'Only Conference', line: 2 });
  });

  it('maps the columns without help, with meals for everyone', () => {
    expect(m.fields.name.column).toBe('Participant Name');
    expect(m.fields.email.column).toBe('Email Address');
    expect(m.fields.phone.column).toBe('Contact Number');
    expect(m.fields.institution.column).toBe('College Name');
    expect(m.fields.quiz).toEqual({ column: 'Registration Type', mode: 'contains', match: 'Quiz' });
    expect(m.fields.conference).toEqual({ column: 'Registration Type', mode: 'contains', match: 'Conference' });
    for (const k of ['breakfast', 'lunch', 'high_tea'] as const) expect(m.fields[k]).toEqual({ column: null, mode: 'all' });
  });

  it('counts everyone once, across sheets', () => {
    expect(c.valid.map((r) => [r.name, r.email, r.regs])).toEqual([
      ['Asha Verma', 'asha.v@gmail.com', 62],
      ['Dev Rana', 'devrana@gmail.com', 62],
      ['Isha Kapoor', 'team.north@gmail.com', 63],
      ['Kabir Sethi', 'team.north@gmail.com', 63],
      ['Dr. Meher Ali (PT)', '', 63],
    ]);
    expect(c.repeats.map((r) => [r.sheet, r.line])).toEqual([['Only Conference', 3]]);
    expect(c.fixed.map((f) => [f.typed, f.email])).toEqual([['devrana@gamil.com', 'devrana@gmail.com']]);
    expect(c.noEmail.map((x) => x.name)).toEqual(['Dr. Meher Ali (PT)']);
    expect(c.shared).toEqual([{ email: 'team.north@gmail.com', names: ['Isha Kapoor', 'Kabir Sethi'] }]);
    expect(c.invalid).toEqual([]);
  });

  it('turns the preview into a report that can be saved with the upload', () => {
    const r = toReport(plan(c, []), s, m);
    expect(r).toMatchObject({ people: 5, fresh: 5, updated: 0, same: 0, leftOut: 0, perEvent: { quiz: 3, conference: 5, lunch: 5 } });
    expect(r.sheets.map((x) => x.name)).toEqual(['Only Conference', 'Quiz + Conference', 'College 01', 'College 02']);
    expect(r.skipped).toEqual(['College Index']);
    expect(r.fixed).toEqual([{ where: 'Only Conference, row 4', name: 'Dev Rana', typed: 'devrana@gamil.com', email: 'devrana@gmail.com' }]);
    expect(r.noEmail).toEqual([{ where: 'Quiz + Conference, row 4', name: 'Dr. Meher Ali (PT)', typed: 'meherali' }]);
    expect(r.repeats).toEqual([{ where: 'Only Conference, row 3', name: 'asha verma', email: 'asha.v@gmail.com', first: 2 }]);
    expect(r.cut).toBeUndefined();
    expect(toReport(plan(c, []), s, m, 0).cut).toBe(true);
    expect(JSON.parse(JSON.stringify(r))).toEqual(r);
  });

  it('a second upload of the same workbook changes nothing', () => {
    const p = plan(c, asImported(c));
    expect([p.fresh.length, p.changes.length, p.same]).toEqual([0, 0, 5]);
  });
});

describe('readWorkbook', () => {
  it('reads the first sheet of an .xlsx and keeps real row numbers', () => {
    const ws = XLSX.utils.aoa_to_sheet([
      FORMS_HEADERS,
      ['11/1/2026 10:16:03', 'riya.shah@gmail.com', 'Riya Shah', 9825012345, 'Bhaikaka University', '1st year', 'Quiz, Conference', 'Lunch', ''],
      [],
      ['11/1/2026 10:20:00', 'arjun@x.in', 'Arjun Patel', '', '', '', 'Conference', '', ''],
    ]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Form Responses 1');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['ignored']]), 'Other');
    const bytes = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
    const s = readWorkbook(XLSX, bytes);
    expect(s.name).toBe('Form Responses 1');
    expect(s.skipped).toEqual(['Other']);
    expect(s.headers).toEqual(FORMS_HEADERS);
    expect(s.rows.map((r) => r.line)).toEqual([2, 4]);
    expect(s.rows[0].cells[3]).toBe('9825012345');
  });

  it('reads CSV text, including non-ASCII names', () => {
    const csv = '﻿Email Address,Full Name,Which events will you attend?\r\nkavya@x.in,Kavyā Désai,"Quiz, Conference"\r\n';
    const s = readWorkbook(XLSX, csv);
    expect(s.headers).toEqual(['Email Address', 'Full Name', 'Which events will you attend?']);
    expect(s.rows[0].cells).toEqual(['kavya@x.in', 'Kavyā Désai', 'Quiz, Conference']);
  });
});

describe('matching people', () => {
  it('fixEmail', () => {
    expect(fixEmail(' Riya.Shah@Gmail.com ')).toEqual({ email: 'riya.shah@gmail.com', fixed: false });
    expect(fixEmail('riya@gmail.con')).toEqual({ email: 'riya@gmail.com', fixed: true });
    expect(fixEmail('riya@yahoo.co.in')).toEqual({ email: 'riya@yahoo.co.in', fixed: false });
    expect(fixEmail('riya@college.edu.con')).toEqual({ email: 'riya@college.edu.con', fixed: false }); // only known providers
    expect(fixEmail('desairiya95')).toEqual({ email: '', fixed: false });
    expect(fixEmail('')).toEqual({ email: '', fixed: false });
  });
  it('nameKey ignores case, titles, punctuation and word order', () => {
    expect(nameKey('Dr. Shailaja Ladani(PT)')).toBe(nameKey('ladani shailaja'));
    expect(nameKey('Shreya H.Nardani')).toBe('h nardani shreya');
    expect(nameKey('Dr.')).toBe('');
  });
  it('phoneKey keeps the last 10 digits', () => {
    expect(phoneKey('+91 98250 13007')).toBe('9825013007');
    expect(phoneKey('98250-13007')).toBe('9825013007');
    expect(phoneKey('123')).toBe('');
    expect(phoneKey(null)).toBe('');
  });
});

describe('people added by hand', () => {
  it('are matched when the sheet has them, and never listed as missing from it', () => {
    const s = toSheet([['Email', 'Name', 'Phone'], ['walkin@x.in', 'Walk In', '9000000077']]);
    const c = checkRows(s, guessMapping(s));
    const p = plan(c, [
      [7, 'walkin@x.in', 'Walk In', '9000000077', '', 28, '{}', 1],
      [8, 'other@x.in', 'Added At Desk', '', '', 28, '{}', 1],
    ]);
    expect(p.fresh).toEqual([]);
    expect(p.changes.map((ch) => ch.id)).toEqual([7]);
    expect(p.missing).toEqual([]);
  });
});

describe('quiz teams', () => {
  const head = ['Registration Type', 'Quiz Category', 'Participant Name', 'College Name', 'Email Address'];
  const q = (name: string, college: string, cat: string) => ['Quiz + Conference', cat, name, college, `${name.split(' ')[0].toLowerCase()}@x.in`];
  const sheet = toSheet([
    head,
    ['Only Conference', '', 'Solo Person', 'North', 'solo@x.in'],
    q('Asha One', 'North', 'Junior Quiz'), q('Bina Two', 'North', 'Junior Quiz'), q('Chetan Three', 'North', 'Junior Quiz'),
    q('Dev Four', 'North', 'Senior Quiz'), q('Esha Five', 'North', 'Senior Quiz'), q('Farah Six', 'North', 'Senior Quiz'),
  ]);

  it('sees teams of 3 in sheet order and numbers them', () => {
    const m = guessMapping(sheet);
    expect(m.fields.team).toEqual({ column: null, mode: 'text' });
    expect(looksLikeTeams(sheet, m)).toBe(true);
    m.fields.team = { column: null, mode: 'groups', size: 3 };
    const c = checkRows(sheet, m);
    expect(c.uneven).toBe(0);
    expect(c.valid.map((r) => r.team ?? '')).toEqual(['', 'Team 1', 'Team 1', 'Team 1', 'Team 2', 'Team 2', 'Team 2']);
    expect(teamList(c.valid)).toEqual([
      { team: 'Team 1', college: 'North', members: ['Asha One', 'Bina Two', 'Chetan Three'] },
      { team: 'Team 2', college: 'North', members: ['Dev Four', 'Esha Five', 'Farah Six'] },
    ]);
  });

  it('breaks a team where the category changes, and says when a team is not full', () => {
    const s = toSheet([head, q('Asha One', 'North', 'Junior Quiz'), q('Bina Two', 'North', 'Junior Quiz'), q('Dev Four', 'North', 'Senior Quiz')]);
    const m = guessMapping(s);
    expect(looksLikeTeams(s, m)).toBe(false);
    m.fields.team = { column: null, mode: 'groups', size: 3 };
    const c = checkRows(s, m);
    expect(c.valid.map((r) => r.team)).toEqual(['Team 1', 'Team 1', 'Team 2']);
    expect(c.uneven).toBe(2);
  });

  it('uses a Team column when the sheet has one', () => {
    const s = toSheet([['Name', 'Email', 'Team Name', 'Events'], ['A A', 'a@x.in', 'Neurons', 'Quiz'], ['B B', 'b@x.in', 'Neurons', 'Quiz']]);
    const m = guessMapping(s);
    expect(m.fields.team).toEqual({ column: 'Team Name', mode: 'text' });
    expect(checkRows(s, m).valid.map((r) => r.team)).toEqual(['Neurons', 'Neurons']);
  });

  it('a team change shows as an update', () => {
    const m = guessMapping(sheet);
    m.fields.team = { column: null, mode: 'groups', size: 3 };
    const c = checkRows(sheet, m);
    const before: PersonRow[] = c.valid.map((r, i) => [i + 1, r.email, r.name, r.phone ?? '', r.institution ?? '', r.regs, JSON.stringify(r.raw), 0, '']);
    const p = plan(c, before);
    expect(p.changes).toHaveLength(6);
    expect(describeChange(p.changes[0])).toEqual(['Team: none → Team 1']);
  });
});

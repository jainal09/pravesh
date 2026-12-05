import { describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import {
  checkRows,
  colName,
  containsItem,
  emptyMapping,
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
import { KIND_BIT } from '../../src/shared/core';
import type { ColumnMapping } from '../../src/shared/api';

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

  it('reports invalid rows with their spreadsheet row number', () => {
    expect(c.invalid.map((r) => [r.line, r.kind])).toEqual([
      [4, 'no_email'],
      [8, 'bad_email'],
      [9, 'no_name'],
    ]);
    expect(c.invalid[0].reason).toBe('Missing email');
  });

  it('keeps the first of repeated emails and reports the rest', () => {
    expect(c.repeats).toEqual([{ line: 6, email: 'riya.shah@gmail.com', name: 'Riya Shah', firstLine: 2 }]);
    expect(c.valid.map((r) => r.email)).toEqual(['riya.shah@gmail.com', 'arjun.patel@gmail.com', 'meera.iyer@outlook.com']);
  });

  it('normalizes email and name, builds the registration mask and raw row', () => {
    const arjun = c.valid[1];
    expect(arjun.name).toBe('Arjun Patel');
    expect(arjun.phone).toBe('+91 9898989898');
    expect(arjun.institution).toBe('Nirma University');
    expect(arjun.regs).toBe(KIND_BIT.conference | KIND_BIT.lunch | KIND_BIT.high_tea);
    expect(arjun.raw['Email Address']).toBe('Arjun.Patel@Gmail.com');
    expect(Object.keys(arjun.raw)).toEqual(FORMS_HEADERS);
    expect(c.valid[0].regs).toBe(31);
    expect(c.valid[2].regs).toBe(KIND_BIT.quiz | KIND_BIT.breakfast);
    expect(c.valid[2].phone).toBeUndefined();
  });

  it('counts registrations per event', () => {
    expect(kindCounts(c.valid)).toEqual({ quiz: 2, conference: 2, breakfast: 2, lunch: 2, high_tea: 2 });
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
    expect(r.valid.map((x) => x.regs)).toEqual([KIND_BIT.lunch, 0, 0]);
  });

  it('toImportRow drops the line number', () => {
    expect('line' in toImportRow(c.valid[0])).toBe(false);
  });

  it('mappingReady needs name and email', () => {
    expect(mappingReady(sheet, m)).toBe(true);
    expect(mappingReady(sheet, emptyMapping())).toBe(false);
  });
});

describe('plan and summary', () => {
  const sheet = formsSheet();
  const c = checkRows(sheet, guessMapping(sheet));

  it('splits new and already imported rows', () => {
    const p = plan(c, ['riya.shah@gmail.com']);
    expect(p.already).toBe(1);
    expect(p.fresh.map((r) => r.email)).toEqual(['arjun.patel@gmail.com', 'meera.iyer@outlook.com']);
    expect(summaryText(p)).toBe('7 rows in file · 1 already imported · 2 new · 3 invalid (1 missing email, 1 bad email, 1 missing name) · 1 repeated email');
  });

  it('uses one reason when all invalid rows share it', () => {
    const s = toSheet([
      ['Email', 'Name'],
      ['', 'A'],
      ['', 'B'],
      ['c@x.in', 'C'],
    ]);
    expect(summaryText(plan(checkRows(s, guessMapping(s)), []))).toBe('3 rows in file · 0 already imported · 1 new · 2 invalid (missing email)');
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

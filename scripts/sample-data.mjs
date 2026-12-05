// Writes Google-Forms-style registration exports for testing the import:
//   test/fixtures/registrations.xlsx         ~520 rows, 3 without email, 2 repeated emails
//   test/fixtures/registrations-plus10.xlsx  the same rows plus 10 new people
// Deterministic: the same seed always gives the same files.
//
//   node scripts/sample-data.mjs

import * as XLSX from 'xlsx';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'test/fixtures');

// mulberry32
let seed = 20261205;
const rand = () => {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = (a) => a[Math.floor(rand() * a.length)];
const weighted = (pairs) => {
  const total = pairs.reduce((n, [, w]) => n + w, 0);
  let r = rand() * total;
  for (const [v, w] of pairs) if ((r -= w) < 0) return v;
  return pairs[pairs.length - 1][0];
};

const FIRST = [
  'Aarav', 'Aditi', 'Akash', 'Amisha', 'Ananya', 'Anjali', 'Ankit', 'Arjun', 'Bhavya', 'Chirag', 'Darshan', 'Devansh',
  'Dhruv', 'Diya', 'Drashti', 'Gaurav', 'Hardik', 'Harsh', 'Heena', 'Hetvi', 'Ishaan', 'Isha', 'Jay', 'Jinal', 'Kavya',
  'Khushi', 'Kunal', 'Mansi', 'Meera', 'Mihir', 'Nandini', 'Neel', 'Nidhi', 'Nikhil', 'Nirali', 'Parth', 'Pooja',
  'Pranav', 'Priya', 'Rahul', 'Riya', 'Rohan', 'Ruchi', 'Saanvi', 'Sagar', 'Sakshi', 'Sanket', 'Shivani', 'Shreya',
  'Siddharth', 'Sneha', 'Tanvi', 'Tejas', 'Urvi', 'Vaidehi', 'Varun', 'Vidhi', 'Vihaan', 'Yash', 'Zeel', 'Aisha',
  'Farhan', 'Zoya', 'Imran', 'Sana', 'Kiran', 'Lakshmi', 'Karthik', 'Divya', 'Arvind', 'Swati', 'Manpreet', 'Gurleen',
  'Joel', 'Ria', 'Krupa', 'Dhwani', 'Om', 'Prachi', 'Rutvik', 'Hiral', 'Keyur', 'Foram', 'Malhar', 'Esha',
];
const LAST = [
  'Patel', 'Shah', 'Desai', 'Mehta', 'Joshi', 'Trivedi', 'Pandya', 'Bhatt', 'Parmar', 'Chauhan', 'Solanki', 'Rathod',
  'Vyas', 'Dave', 'Modi', 'Thakkar', 'Panchal', 'Prajapati', 'Amin', 'Gohil', 'Raval', 'Christian', 'Sharma', 'Iyer',
  'Nair', 'Reddy', 'Rao', 'Kulkarni', 'Banerjee', 'Mukherjee', 'Singh', 'Gupta', 'Verma', 'Khan', 'Sheikh', 'Menon',
  'Pillai', 'Das', 'Ghosh', 'Kapoor', 'Fernandes', "D'Souza", 'Jain', 'Agarwal', 'Chaudhary', 'Mistry', 'Vaghela',
];
const INSTITUTIONS = [
  'Pramukhswami Medical College, Karamsad',
  'Bhaikaka University',
  'K M Patel Institute of Physiotherapy',
  'Sardar Patel University',
  'Charotar University of Science and Technology',
  'Nirma University',
  'Gujarat University',
  'M S University of Baroda',
  'GCS Medical College, Ahmedabad',
  'Dharmsinh Desai University',
  'B J Medical College',
  'GMERS Medical College, Gandhinagar',
];
const YEARS = ['1st year', '2nd year', '3rd year', 'Final year', 'Intern', 'PG resident', 'Faculty'];
const DOMAINS = ['gmail.com', 'gmail.com', 'gmail.com', 'yahoo.co.in', 'outlook.com', 'rediffmail.com', 'bhaikakauniv.edu.in'];
const NOTES = [
  '', '', '', '', '', '', '', '', 'Vegetarian', 'Jain food please', 'Need wheelchair access', 'Will arrive by 10 am',
  'First time at QUIZCON', 'Coming with my team of 3', 'No onion, no garlic', 'Can I get a certificate?',
];

const usedEmails = new Set();
function person() {
  const first = pick(FIRST);
  const last = pick(LAST);
  const base = `${first}.${last}`.toLowerCase().replace(/[^a-z.]/g, '');
  let email;
  do email = `${base}${rand() < 0.6 ? Math.floor(rand() * 99) + 1 : ''}@${pick(DOMAINS)}`;
  while (usedEmails.has(email));
  usedEmails.add(email);
  const phoneDigits = `${pick(['98', '99', '97', '96', '94', '90', '81', '70', '63'])}${String(Math.floor(rand() * 1e8)).padStart(8, '0')}`;
  const phone = weighted([
    [phoneDigits, 5],
    [`+91 ${phoneDigits}`, 3],
    [`${phoneDigits.slice(0, 5)} ${phoneDigits.slice(5)}`, 2],
  ]);
  const events = weighted([
    ['Quiz, Conference', 40],
    ['Conference', 45],
    ['Quiz', 15],
  ]);
  const meals = weighted([
    ['Breakfast, Lunch, High Tea', 60],
    ['Lunch, High Tea', 18],
    ['Lunch', 8],
    ['Breakfast, Lunch', 8],
    ['', 6],
  ]);
  const name = rand() < 0.04 ? `${first.toUpperCase()} ${last.toUpperCase()}` : `${first} ${last}`;
  return { email, name, phone, institution: pick(INSTITUTIONS), year: pick(YEARS), events, meals, note: pick(NOTES) };
}

const HEADERS = [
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

// Timestamps from 1 Nov 2026, a few minutes apart, as Excel date cells. Built from wall-clock
// parts because SheetJS writes local time; this keeps the file the same in every time zone.
let sec = 10 * 3600;
const nextTs = () => {
  sec += Math.floor(rand() * 5400 + 300);
  return new Date(2026, 10, 1, 0, 0, sec);
};
const row = (p) => [nextTs(), p.email, p.name, p.phone, p.institution, p.year, p.events, p.meals, p.note];

const base = [];
for (let i = 0; i < 520; i++) base.push(row(person()));

// 3 rows without email (people who skipped the field on an older form version)
for (const i of [57, 230, 411]) base[i][1] = '';
// 2 rows that repeat an earlier email (submitted twice), with different case and spacing
base[148][1] = `  ${base[20][1].toUpperCase()} `;
base[148][2] = base[20][2];
base[333][1] = base[101][1].replace(/^./, (c) => c.toUpperCase());
base[333][2] = base[101][2];

const extra = [];
for (let i = 0; i < 10; i++) extra.push(row(person()));

function write(file, rows) {
  const ws = XLSX.utils.aoa_to_sheet([HEADERS, ...rows], { cellDates: true, dateNF: 'm/d/yyyy h:mm:ss' });
  ws['!cols'] = HEADERS.map((h) => ({ wch: Math.min(40, Math.max(12, h.length)) }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Form Responses 1');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', compression: true });
  writeFileSync(join(outDir, file), buf);
  console.log(`${file}: ${rows.length} rows`);
}

mkdirSync(outDir, { recursive: true });
write('registrations.xlsx', base);
write('registrations-plus10.xlsx', [...base, ...extra]);

// Fill a deployment with demo data for trying Pravesh out.
//
//   node scripts/seed-demo.mjs --as <admin-username> [--local] [--base <url>] [--file <xlsx>]
//
// Goes through the real API, like the dashboard would:
//   - three event days (today and the next two, IST) with the default windows
//   - registrations from test/fixtures/registrations.xlsx, plus a few named testers
//   - check-ins for windows that have already started today, a few duplicate and
//     "not registered" scans, and one offline conflict so the Duplicates page has an entry
// It signs in by creating a 30-minute session directly in D1 (no password needed) and
// deletes that session when done. Safe to run again: existing days and people are skipped.

import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import XLSX from 'xlsx';

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : dflt;
};
const local = args.includes('--local');
const as = opt('--as');
const base = opt('--base', local ? 'http://127.0.0.1:8787' : 'https://pravesh.quizcon.workers.dev').replace(/\/$/, '');
const file = opt('--file', 'test/fixtures/registrations.xlsx');
if (!as) {
  console.error('Usage: node scripts/seed-demo.mjs --as <admin-username> [--local] [--base <url>] [--file <xlsx>]');
  process.exit(1);
}

const TESTERS = [
  ['Devanshi Gosaliya', 'devanshi.gosaliya@example.com', 'Bhaikaka University'],
  ['Test Volunteer One', 'tester1@example.com', 'Bhaikaka University'],
  ['Test Volunteer Two', 'tester2@example.com', 'Bhaikaka University'],
];
const BIT = { quiz: 1, conference: 2, breakfast: 4, lunch: 8, high_tea: 16 };
const IST = 330 * 60_000;

function d1(sql) {
  const out = execFileSync('npx', ['wrangler', 'd1', 'execute', 'pravesh', local ? '--local' : '--remote', '--json', '--command', sql], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return JSON.parse(out.slice(out.indexOf('[')))[0].results;
}

const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
const admin = d1(`SELECT id, role FROM admins WHERE username = ${q(as)}`)[0];
if (!admin || admin.role !== 'admin') throw new Error(`No admin account named "${as}".`);
const token = randomBytes(32).toString('base64url');
const sid = createHash('sha256').update(token).digest('hex');
d1(`INSERT INTO sessions (id, admin_id, expires_at, created_at) VALUES (${q(sid)}, ${admin.id}, ${Date.now() + 30 * 60_000}, ${Date.now()})`);

async function api(path, body) {
  const res = await fetch(base + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { cookie: `pv_s=${token}`, origin: base, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${path}: ${res.status} ${data.error ?? ''}`);
  return data;
}

const pick = (arr, share) => arr.filter(() => Math.random() < share);
const between = (a, b) => Math.round(a + Math.random() * (b - a));

try {
  // ---- Days and windows ----
  const istDate = (offsetDays) => new Date(Date.now() + IST + offsetDays * 86_400_000).toISOString().slice(0, 10);
  let { days } = await api('/api/checkpoints');
  for (let i = 0; i < 3; i++) {
    const date = istDate(i);
    if (days.some((d) => d.date === date)) continue;
    const day = await api('/api/admin/days', { date, label: `Day ${i + 1}` });
    await api(`/api/admin/days/${day.id}/template`, {});
    console.log(`Added ${day.label} (${date}) with the default windows`);
  }

  // ---- Registrations ----
  const wb = XLSX.read(readFileSync(file));
  const sheet = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, raw: false, defval: '' });
  const [head, ...body] = sheet;
  const col = (name) => head.indexOf(name);
  const seen = new Set();
  const rows = [];
  for (const r of body) {
    // Sample addresses use real providers (gmail.com, ...). Make them undeliverable under the
    // reserved .example domain, so a test of the mailer sheet can never reach a real inbox.
    const raw = String(r[col('Email Address')]).trim().toLowerCase();
    const email = !raw || raw.endsWith('@example.com') ? raw : `${raw}.example`;
    if (!email || seen.has(email)) continue;
    seen.add(email);
    const events = String(r[col('Which events will you attend?')]).toLowerCase();
    const meals = String(r[col('Meals required')]).toLowerCase();
    let regs = 0;
    if (events.includes('quiz')) regs |= BIT.quiz;
    if (events.includes('conference')) regs |= BIT.conference;
    if (meals.includes('breakfast')) regs |= BIT.breakfast;
    if (meals.includes('lunch')) regs |= BIT.lunch;
    if (meals.includes('high tea')) regs |= BIT.high_tea;
    rows.push({
      email,
      name: String(r[col('Full Name')]).trim(),
      phone: String(r[col('Phone Number')]).trim(),
      institution: String(r[col('College / Institution')]).trim(),
      regs,
      raw: { ...Object.fromEntries(head.map((h, i) => [h, String(r[i] ?? '')])), 'Email Address': email },
    });
  }
  for (const [name, email, institution] of TESTERS) {
    rows.push({
      email, name, institution, regs: 31,
      raw: { 'Full Name': name, 'Email Address': email, 'College / Institution': institution, 'Which events will you attend?': 'Quiz, Conference', 'Meals required': 'Breakfast, Lunch, High Tea' },
    });
  }

  const existing = new Set();
  for (let i = 0; i < rows.length; i += 300) {
    (await api('/api/admin/upload/preview', { emails: rows.slice(i, i + 300).map((r) => r.email) })).existing.forEach((e) => existing.add(e));
  }
  const fresh = rows.filter((r) => !existing.has(r.email));
  if (fresh.length) {
    const t = (column) => ({ column, mode: 'text' });
    const has = (column, match) => ({ column, mode: 'contains', match });
    const mapping = {
      fields: {
        name: t('Full Name'), email: t('Email Address'), phone: t('Phone Number'), institution: t('College / Institution'),
        quiz: has('Which events will you attend?', 'Quiz'), conference: has('Which events will you attend?', 'Conference'),
        breakfast: has('Meals required', 'Breakfast'), lunch: has('Meals required', 'Lunch'), high_tea: has('Meals required', 'High tea'),
      },
    };
    const { uploadId } = await api('/api/admin/upload/start', {
      filename: 'demo-registrations.xlsx', total: body.length + TESTERS.length, skipped: rows.length - fresh.length, invalid: body.length + TESTERS.length - rows.length, mapping,
    });
    let inserted = 0;
    for (let i = 0; i < fresh.length; i += 100) inserted += (await api('/api/admin/upload/rows', { uploadId, rows: fresh.slice(i, i + 100) })).inserted;
    await api('/api/admin/upload/finish', { uploadId });
    console.log(`Imported ${inserted} people (${existing.size} already there)`);
  } else {
    console.log('Everyone is already imported');
  }

  // ---- Check-ins for windows that already started today ----
  const boot = await api('/api/manual/bootstrap');
  if (boot.checkins.length) {
    console.log(`Skipping demo check-ins: ${boot.checkins.length} already exist`);
  } else {
    const now = Date.now();
    const today = istDate(0);
    const dayId = boot.days.find((d) => d.date === today)?.id;
    const testers = new Set(TESTERS.map((t) => t[1]));
    const people = boot.attendees.filter((a) => !testers.has(a[2]));
    const items = [];
    const desk = ['desk-1', 'desk-2'];
    for (const cp of boot.checkpoints.filter((c) => c.dayId === dayId && c.start < now)) {
      const eligible = people.filter((a) => cp.everyone || a[5] & BIT[cp.kind]);
      const done = now >= cp.end;
      const share = done ? 0.82 : Math.min(0.75, ((now - cp.start) / (cp.end - cp.start)) * 0.9);
      for (const a of pick(eligible, share)) {
        items.push({ id: randomUUID(), type: 'checkin', attendeeId: a[0], checkpointId: cp.id, clientTime: between(cp.start, Math.min(now - 60_000, cp.end - 60_000)), deviceId: desk[a[0] % 2] });
      }
      // a few rejected tries for the history and the dashboard
      for (const a of pick(people.filter((p) => !(p[5] & BIT[cp.kind])), 0.02)) {
        items.push({ id: randomUUID(), type: 'attempt', result: 'not_eligible', attendeeId: a[0], checkpointId: cp.id, clientTime: between(cp.start, Math.min(now, cp.end)), deviceId: 'desk-1' });
      }
    }
    // one offline conflict: two desks checked the same person in
    const first = items.find((i) => i.type === 'checkin');
    if (first) items.push({ ...first, id: randomUUID(), clientTime: first.clientTime + 90_000, deviceId: first.deviceId === 'desk-1' ? 'desk-2' : 'desk-1' });

    let since = 0;
    for (let i = 0; i < items.length; i += 200) {
      const res = await api('/api/manual/sync', { since, lastAttendeeId: 0, items: items.slice(i, i + 200) });
      since = res.serverTime;
    }
    console.log(`Recorded ${items.filter((i) => i.type === 'checkin').length} check-ins and ${items.filter((i) => i.type === 'attempt').length} rejected tries`);

    // live scanner results in an open window: a duplicate for someone already in
    const open = boot.checkpoints.find((c) => c.dayId === dayId && c.start <= now && now < c.end && items.some((i) => i.checkpointId === c.id));
    if (open) {
      const byId = new Map(boot.attendees.map((a) => [a[0], a]));
      const tokens = d1(`SELECT id, token FROM attendees WHERE id IN (${items.filter((i) => i.checkpointId === open.id && i.type === 'checkin').slice(0, 3).map((i) => i.attendeeId).join(',')})`);
      for (const t of tokens) {
        const r = await api('/api/scan', { scanId: randomUUID(), token: t.token, checkpointId: open.id, deviceId: 'scan-gate-1', clientTime: Date.now() });
        console.log(`Scan ${byId.get(t.id)?.[1]} at ${open.label}: ${r.result}`);
      }
    }
  }
} finally {
  d1(`DELETE FROM sessions WHERE id = ${q(sid)}`);
}
console.log(`Done: ${base}/admin`);

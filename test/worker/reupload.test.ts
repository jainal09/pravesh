// The registration sheet is uploaded again and again: new people are added, changed rows update
// their person, nobody is removed. Several people can share an email; some have none.
import { SELF, env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import type { EmailSummary, HeldMail, ImportRow, MailerPending, ManualSyncResponse, PersonRow, RegistrantDetail, UploadDetail } from '../../src/shared/api';
import { KIND_BIT } from '../../src/shared/core';
import { BASE, adminClient, importRows, meta, type Client } from './helpers';

const conf = KIND_BIT.conference | KIND_BIT.breakfast | KIND_BIT.lunch | KIND_BIT.high_tea;
const quiz = conf | KIND_BIT.quiz;
const row = (name: string, email: string, regs: number, phone = ''): ImportRow => ({
  name, email, regs, phone, institution: 'North College', raw: { 'Participant Name': name, 'Email Address': email },
});

const sheet: ImportRow[] = [
  row('Isha Kapoor', 'team.north@gmail.com', quiz, '9000000003'),
  row('Kabir Sethi', 'team.north@gmail.com', quiz, '9000000004'),
  row('Dr. Meher Ali (PT)', '', quiz, '9000000005'), // no usable email in the sheet
  row('Asha Verma', 'asha.v@gmail.com', conf, '9000000001'),
];

let c: Client;
let people: PersonRow[];
const byName = (n: string) => people.find((p) => p[2] === n)!;
const load = async () => (people = (await c.get<{ people: PersonRow[] }>('/api/admin/upload/people')).people);
/** The mailer sheet asking who still needs their pass email. */
async function pending(): Promise<MailerPending> {
  const res = await SELF.fetch(`${BASE}/api/mailer/pending?limit=500`, { headers: { authorization: 'Bearer test-mailer-key-0123456789' } });
  expect(res.status).toBe(200);
  return res.json();
}

beforeAll(async () => {
  c = await adminClient('reup', 'correct horse battery');
  const r = await importRows(c, sheet, 'QuizCon_2026.xlsx');
  expect(r.inserted).toBe(4);
  await c.post('/api/admin/email/release');
  await load();
});

describe('people in the registration sheet', () => {
  it('gives each person on a shared email their own pass', async () => {
    const team = people.filter((p) => p[1] === 'team.north@gmail.com');
    expect(team.map((p) => p[2])).toEqual(['Isha Kapoor', 'Kabir Sethi']);
    const tokens = await env.DB.prepare("SELECT COUNT(DISTINCT token) AS n FROM attendees WHERE email = 'team.north@gmail.com'").first<{ n: number }>();
    expect(tokens!.n).toBe(2);
  });

  it('keeps someone without an email, out of the pass email queue, and says who', async () => {
    expect(byName('Dr. Meher Ali (PT)')[1]).toBe('');
    const s = await c.get<EmailSummary>('/api/admin/email');
    expect(s).toMatchObject({ total: 4, emailed: 0, notEmailed: 3, noEmail: 1 });
    // The saved column mapping says which raw column held the email.
    expect(s.noEmailPeople).toEqual([{ id: byName('Dr. Meher Ali (PT)')[0], name: 'Dr. Meher Ali (PT)', typed: '' }]);
    const { batch } = await c.post('/api/admin/email/batches', { scope: 'new' });
    expect(batch.count).toBe(3);
  });

  it('takes someone off the no-email reminder once their pass was given another way, and back', async () => {
    const meher = byName('Dr. Meher Ali (PT)')[0];
    await c.post(`/api/admin/registrants/${meher}/pass-given`, { given: true });
    let s = await c.get<EmailSummary>('/api/admin/email');
    expect(s).toMatchObject({ total: 4, notEmailed: 3, noEmail: 0, passGiven: 1, noEmailPeople: [] });
    const d = await c.get<RegistrantDetail>(`/api/admin/registrants/${meher}`);
    expect(d.passGiven).toMatchObject({ by: 'reup' });
    expect(d.passGiven!.at).toBeGreaterThan(0);
    const list = await c.get('/api/admin/registrants?status=no_email');
    expect(list.rows.map((r: { name: string; passGiven: boolean }) => [r.name, r.passGiven])).toEqual([['Dr. Meher Ali (PT)', true]]);
    // Still never in the mailer's queue.
    expect((await pending()).people.some((p) => p.id === meher)).toBe(false);
    const changes = await c.get('/api/admin/changes');
    expect(changes.changes[0].what).toBe("Marked Dr. Meher Ali (PT)'s pass as given another way (no usable email)");

    await c.post(`/api/admin/registrants/${meher}/pass-given`, { given: false });
    s = await c.get<EmailSummary>('/api/admin/email');
    expect(s).toMatchObject({ noEmail: 1, passGiven: 0 });
    expect((await c.get<RegistrantDetail>(`/api/admin/registrants/${meher}`)).passGiven).toBeNull();
    await c.post('/api/admin/registrants/999999/pass-given', { given: true }, 404);
  });

  it('dismisses the no-email warning for someone the organisers are not emailing, and shows it again', async () => {
    const meher = byName('Dr. Meher Ali (PT)')[0];
    await c.post('/api/admin/email/no-email/dismiss', {}, 400);
    expect(await c.post('/api/admin/email/no-email/dismiss', { ids: [meher], dismissed: true })).toEqual({ changed: 1 });
    // Again: nothing more to do.
    expect(await c.post('/api/admin/email/no-email/dismiss', { all: true, dismissed: true })).toEqual({ changed: 0 });
    let s = await c.get<EmailSummary>('/api/admin/email');
    expect(s).toMatchObject({ noEmail: 0, passGiven: 0, dismissed: 1, noEmailPeople: [] });
    expect(s.setAside).toEqual([{ id: meher, name: 'Dr. Meher Ali (PT)', why: 'dismissed', at: expect.any(Number), by: 'reup' }]);
    expect((await c.get<RegistrantDetail>(`/api/admin/registrants/${meher}`)).noEmailDismissed).toMatchObject({ by: 'reup' });
    expect((await c.get('/api/admin/changes')).changes[0].what).toBe('Dismissed the no-usable-email warning for Dr. Meher Ali (PT)');

    // Pass given another way wins over dismissed in the list, and Show all again leaves it alone.
    await c.post(`/api/admin/registrants/${meher}/pass-given`, { given: true });
    s = await c.get<EmailSummary>('/api/admin/email');
    expect(s).toMatchObject({ noEmail: 0, passGiven: 1, dismissed: 0 });
    expect(s.setAside.map((p) => p.why)).toEqual(['given']);
    await c.post(`/api/admin/registrants/${meher}/pass-given`, { given: false });

    expect(await c.post('/api/admin/email/no-email/dismiss', { all: true, dismissed: false })).toEqual({ changed: 1 });
    s = await c.get<EmailSummary>('/api/admin/email');
    expect(s).toMatchObject({ noEmail: 1, passGiven: 0, dismissed: 0, setAside: [] });
    expect((await c.get<RegistrantDetail>(`/api/admin/registrants/${meher}`)).noEmailDismissed).toBeNull();
  });

  it('updates changed people: registrations, a corrected email, a corrected name', async () => {
    const asha = byName('Asha Verma')[0];
    const meher = byName('Dr. Meher Ali (PT)')[0];
    const isha = byName('Isha Kapoor')[0];
    // Asha was emailed before her address was corrected.
    await env.DB.prepare("UPDATE attendees SET emailed_at = 1, emailed_via = 'mailer' WHERE id = ?1").bind(asha).run();

    const { uploadId } = await c.post('/api/admin/upload/start', { filename: 'QuizCon_2026 (1).xlsx', total: 5, skipped: 1, invalid: 0, mapping: null });
    const add = await c.post('/api/admin/upload/rows', { uploadId, rows: [row('Rohan Mehta', 'rohan@gmail.com', conf)] });
    expect(add.inserted).toBe(1);
    const upd = await c.post('/api/admin/upload/update', {
      uploadId,
      rows: [
        { ...row('Asha Verma', 'asha.verma@gmail.com', quiz, '9000000001'), id: asha },
        { ...row('Dr. Meher Ali (PT)', 'meher.ali@gmail.com', quiz, '9000000005'), id: meher },
        { ...row('Isha Kapur', 'team.north@gmail.com', quiz, '9000000003'), id: isha },
      ],
    });
    expect(upd).toEqual({ updated: 3 });
    const { upload } = await c.post('/api/admin/upload/finish', { uploadId });
    expect(upload).toMatchObject({ total: 5, newRows: 1, updated: 3, skipped: 1 });

    const d = await c.get<RegistrantDetail>(`/api/admin/registrants/${asha}`);
    expect(d).toMatchObject({ email: 'asha.verma@gmail.com', regs: quiz, emailedAt: null });
    expect(d.eligibility.map((e) => e.kind).sort()).toEqual(['breakfast', 'conference', 'high_tea', 'lunch', 'quiz']);
    const round = await env.DB.prepare('SELECT mail_round FROM attendees WHERE id = ?1').bind(asha).first<{ mail_round: number }>();
    expect(round!.mail_round).toBe(1);
    expect((await c.get<RegistrantDetail>(`/api/admin/registrants/${isha}`)).name).toBe('Isha Kapur');

    expect(JSON.parse(await meta('reg_counts'))).toMatchObject({ quiz: 4, conference: 5 });
    expect(await meta('attendees_total')).toBe('5');
    expect(await meta('attendees_emailed')).toBe('0');
    // The corrected addresses and the new person wait for Send new emails.
    const s = await c.get<EmailSummary>('/api/admin/email');
    expect(s).toMatchObject({ total: 5, notEmailed: 2, held: 3, noEmail: 0 });
    const held = await c.get<HeldMail>('/api/admin/email/held');
    expect(held.people.map((p) => [p.name, p.why])).toEqual([['Dr. Meher Ali (PT)', 'new'], ['Asha Verma', 'changed'], ['Rohan Mehta', 'new']]);
    expect((await pending()).people.map((p) => p.name)).not.toContain('Asha Verma');
    expect(await c.post('/api/admin/email/release')).toEqual({ released: 3 });
    expect((await pending()).people.map((p) => p.name)).toEqual(expect.arrayContaining(['Asha Verma', 'Dr. Meher Ali (PT)', 'Rohan Mehta']));
  });

  it('drops a registration the sheet no longer has', async () => {
    await load();
    const isha = byName('Isha Kapur')[0];
    const { uploadId } = await c.post('/api/admin/upload/start', { filename: 'x.xlsx', total: 1, skipped: 0, invalid: 0, mapping: null });
    await c.post('/api/admin/upload/update', { uploadId, rows: [{ ...row('Isha Kapur', 'team.north@gmail.com', conf), id: isha }] });
    await c.post('/api/admin/upload/finish', { uploadId });
    const d = await c.get<RegistrantDetail>(`/api/admin/registrants/${isha}`);
    expect(d.eligibility.map((e) => e.kind)).not.toContain('quiz');
    expect(JSON.parse(await meta('elig_counts')).quiz).toEqual({ '0': 3 });
  });

  it('sends the corrections to offline laptops on their next sync', async () => {
    const laptop = await adminClient('desk', 'correct horse battery');
    const boot = await laptop.get('/api/manual/bootstrap');
    const since = boot.serverTime as number;
    const lastId = Math.max(...boot.attendees.map((a: number[]) => a[0]));
    // Push the earlier updates past the 5 s overlap a sync allows for clock drift.
    await env.DB.prepare('UPDATE attendees SET updated_at = MIN(updated_at, ?1)').bind(since - 10_000).run();
    const quiet = await laptop.post<ManualSyncResponse>('/api/manual/sync', { since, lastAttendeeId: lastId, items: [] });
    expect(quiet.attendees).toEqual([]);

    await load();
    const rohan = byName('Rohan Mehta')[0];
    const { uploadId } = await c.post('/api/admin/upload/start', { filename: 'y.xlsx', total: 1, skipped: 0, invalid: 0, mapping: null });
    await c.post('/api/admin/upload/update', { uploadId, rows: [{ ...row('Rohan Mehta', 'rohan@gmail.com', quiz), id: rohan }] });
    const next = await laptop.post<ManualSyncResponse>('/api/manual/sync', { since, lastAttendeeId: lastId, items: [] });
    expect(next.attendees.map((a) => [a[0], a[5]])).toEqual([[rohan, quiz]]);
  });

  it('a retried chunk adds nobody twice', async () => {
    const { uploadId } = await c.post('/api/admin/upload/start', { filename: 'z.xlsx', total: 1, skipped: 0, invalid: 0, mapping: null });
    const rows = [row('Neha Joshi', 'neha@gmail.com', conf)];
    expect((await c.post('/api/admin/upload/rows', { uploadId, rows })).inserted).toBe(1);
    expect((await c.post('/api/admin/upload/rows', { uploadId, rows })).inserted).toBe(0);
  });
});

describe('the mailer sheet', () => {
  it('skips people without an email, and does not count them as still to send', async () => {
    const { uploadId } = await c.post('/api/admin/upload/start', { filename: 'w.xlsx', total: 1, skipped: 0, invalid: 0, mapping: null });
    await c.post('/api/admin/upload/rows', { uploadId, rows: [row('Tara Nair', 'tara.nair', conf, '9000000009')] });
    await c.post('/api/admin/upload/finish', { uploadId });
    const t = await env.DB.prepare("SELECT email FROM attendees WHERE name = 'Tara Nair'").first<{ email: string }>();
    expect(t!.email).toBe('');
    const p = await pending();
    expect(p.people.map((x) => x.name)).not.toContain('Tara Nair');
    expect(p.remaining).toBe(p.people.length);
  });
});

describe('upload reports', () => {
  it('keeps the report sent with an upload and lists who it added', async () => {
    const report = { sheets: [{ name: 'Only Conference', rows: 1 }], skipped: ['College Index'], people: 1, fresh: 1, updated: 0, same: 0, leftOut: 0,
      perEvent: { conference: 1 }, fixed: [{ where: 'Row 2', name: 'Om Shah', typed: 'om@gmail.con', email: 'om@gmail.com' }],
      noEmail: [], shared: [], repeats: [], invalid: [], changes: [], missing: [] };
    const { uploadId } = await c.post('/api/admin/upload/start', { filename: 'report.xlsx', total: 1, skipped: 0, invalid: 0, mapping: null, report });
    await c.post('/api/admin/upload/rows', { uploadId, rows: [row('Om Shah', 'om@gmail.com', conf)] });
    await c.post('/api/admin/upload/finish', { uploadId });
    const d = await c.get<UploadDetail>(`/api/admin/uploads/${uploadId}`);
    expect(d.upload).toMatchObject({ filename: 'report.xlsx', newRows: 1, by: 'reup' });
    expect(d.report).toEqual(report);
    expect(d.added.map((p) => [p.name, p.email])).toEqual([['Om Shah', 'om@gmail.com']]);
    await c.get('/api/admin/uploads/99999', 404);
    // The log list stays light: no reports in it.
    const { uploads } = await c.get<{ uploads: Record<string, unknown>[] }>('/api/admin/uploads');
    expect(uploads.every((u) => !('report_json' in u) && !('report' in u))).toBe(true);
  });

  it('an upload without a report still shows who it added', async () => {
    const { uploads } = await c.get<{ uploads: { id: number; filename: string }[] }>('/api/admin/uploads');
    const first = uploads.find((u) => u.filename === 'QuizCon_2026.xlsx')!;
    const d = await c.get<UploadDetail>(`/api/admin/uploads/${first.id}`);
    expect(d.report).toBeNull();
    expect(d.added.length).toBe(4);
  });
});

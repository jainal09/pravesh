// Editing a person on the dashboard, the "Send new emails" gate, and re-uploads that keep dashboard edits.
import { SELF, env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import type { ChangesPage, EditPerson, EmailSummary, HeldMail, MailerPending, PersonRow, RegistrantDetail, RegistrantPage } from '../../src/shared/api';
import { KIND_BIT, personKey } from '../../src/shared/core';
import { BASE, adminClient, idOf, importRows, meta, person, type Client } from './helpers';

let c: Client;
const pending = async (): Promise<MailerPending> =>
  (await SELF.fetch(`${BASE}/api/mailer/pending?limit=500`, { headers: { authorization: 'Bearer test-mailer-key-0123456789' } })).json();
const queued = async () => (await pending()).people.map((p) => p.email);
const held = () => c.get<HeldMail>('/api/admin/email/held');
const detail = (id: number) => c.get<RegistrantDetail>(`/api/admin/registrants/${id}`);
const lastChange = async () => (await c.get<ChangesPage>('/api/admin/changes')).changes[0].what;
const edit = (id: number, d: RegistrantDetail, patch: Partial<EditPerson>, status = 200) =>
  c.json('PUT', `/api/admin/registrants/${id}`, { name: d.name, email: d.email, phone: d.phone ?? '', institution: d.institution ?? '', regs: d.regs, ...patch }, status);

const conf = KIND_BIT.conference | KIND_BIT.lunch;

beforeAll(async () => {
  c = await adminClient('editor', 'correct horse battery');
  await importRows(c, [person(1, ['conference', 'lunch']), person(2, ['conference', 'lunch']), person(3, ['conference'])]);
});

describe('Send new emails', () => {
  it('holds new people from an upload until someone presses it', async () => {
    expect((await held()).count).toBe(3);
    expect(await queued()).toEqual([]);
    expect((await c.get<RegistrantPage>('/api/admin/registrants?status=held')).total).toBe(3);
    expect((await detail(await idOf('person1@example.com'))).mailHeld).toBe(true);

    expect(await c.post('/api/admin/email/release')).toEqual({ released: 3 });
    expect(await lastChange()).toBe('Sent new emails: 3 people (Person 001, Person 002, Person 003)');
    expect((await held()).count).toBe(0);
    expect(await queued()).toEqual(['person1@example.com', 'person2@example.com', 'person3@example.com']);
    expect(await c.post('/api/admin/email/release')).toEqual({ released: 0 });
    // The Email page names who is in the queue, and Registrants can list them.
    const s = await c.get<EmailSummary>('/api/admin/email');
    expect(s.queuePeople.map((p) => p.name)).toEqual(['Person 001', 'Person 002', 'Person 003']);
    expect((await c.get<RegistrantPage>('/api/admin/registrants?status=queued')).total).toBe(3);
  });

  it('holds someone added by hand', async () => {
    const { person: p } = await c.post('/api/admin/registrants', { name: 'Walk In', email: 'walkin@example.com', regs: conf });
    expect((await held()).people).toEqual([{ id: p.id, name: 'Walk In', email: 'walkin@example.com', why: 'new' }]);
    expect(await queued()).not.toContain('walkin@example.com');
    await c.post('/api/admin/email/release');
    expect(await queued()).toContain('walkin@example.com');
  });
});

describe('Edit details', () => {
  it('changes name, phone, college and events, without touching the pass email', async () => {
    const id = await idOf('person2@example.com');
    const d = await detail(id);
    const r = await edit(id, d, { name: 'Person Two', phone: '9111111111', institution: 'North College', regs: d.regs | KIND_BIT.quiz });
    expect(r).toEqual({ ok: true, emailChanged: false, held: false });
    const after = await detail(id);
    expect(after).toMatchObject({ name: 'Person Two', phone: '9111111111', institution: 'North College', regs: d.regs | KIND_BIT.quiz, mailHeld: false });
    expect(after.eligibility.map((e) => e.kind).sort()).toEqual(['conference', 'lunch', 'quiz']);
    expect(JSON.parse(await meta('reg_counts')).quiz).toBe(1);
    expect(await lastChange()).toBe(
      `Edited Person Two (code QC-${String(id).padStart(4, '0')}): name Person 002 → Person Two; phone 9000000002 → 9111111111; college Test College → North College; events + Quiz`,
    );
    // Taking an event away removes it too.
    await edit(id, after, { regs: KIND_BIT.conference });
    expect((await detail(id)).eligibility.map((e) => e.kind)).toEqual(['conference']);
  });

  it('a new email address clears "emailed" and waits for Send new emails', async () => {
    const id = await idOf('person1@example.com');
    await env.DB.prepare("UPDATE attendees SET emailed_at = 1, emailed_via = 'mailer' WHERE id = ?1").bind(id).run();
    const d = await detail(id);
    expect(await edit(id, d, { email: ' Person1.NEW@Gmail.con ' })).toEqual({ ok: true, emailChanged: true, held: true });
    const after = await detail(id);
    expect(after).toMatchObject({ email: 'person1.new@gmail.com', emailedAt: null, mailHeld: true });
    expect((await held()).people.find((p) => p.id === id)?.why).toBe('changed');
    expect(await queued()).not.toContain('person1.new@gmail.com');
    const s = await c.get<EmailSummary>('/api/admin/email');
    expect(s.held).toBe(1);
    await c.post('/api/admin/email/release');
    const q = (await pending()).people.find((p) => p.id === id);
    expect(q).toMatchObject({ email: 'person1.new@gmail.com', round: 1 });
  });

  it('"Send again" goes straight to the queue', async () => {
    const id = await idOf('person3@example.com');
    await env.DB.prepare("UPDATE attendees SET emailed_at = 1, emailed_via = 'mailer', mail_hold = 1 WHERE id = ?1").bind(id).run();
    await c.post(`/api/admin/registrants/${id}/resend`);
    expect((await detail(id)).mailHeld).toBe(false);
    expect(await queued()).toContain('person3@example.com');
  });

  it('refuses a bad email, no events, someone else’s name and email, and an unknown person', async () => {
    const id = await idOf('person3@example.com');
    const d = await detail(id);
    await edit(id, d, { email: 'not an email' }, 400);
    await edit(id, d, { regs: 0 }, 400);
    await edit(id, d, { name: ' ' }, 400);
    const other = await detail(await idOf('walkin@example.com'));
    const r = await edit(id, d, { name: other.name, email: other.email, phone: other.phone ?? '' }, 409);
    expect(r.error).toMatch(/Walk In \(code QC-\d{4}\) already has this name and email/);
    await c.json('PUT', '/api/admin/registrants/999999', { name: 'X', email: '', phone: '', institution: '', regs: conf }, 404);
    expect(await edit(id, d, {})).toEqual({ ok: true, emailChanged: false, held: false });
  });
});

describe('re-uploading the sheet after an edit', () => {
  /** The sheet row for person 4, as the browser sends it for a changed person. */
  const sheetRow = (id: number, email: string, phone = '9000000004') => ({
    id, email, name: 'Person 004', phone, institution: 'Test College', regs: conf, raw: { 'Full name': 'Person 004', 'Email address': email },
  });
  const update = async (rows: unknown[]) => {
    const { uploadId } = await c.post('/api/admin/upload/start', { filename: 'again.xlsx', total: rows.length, skipped: 0, invalid: 0, mapping: null });
    const r = await c.post('/api/admin/upload/update', { uploadId, rows });
    await c.post('/api/admin/upload/finish', { uploadId });
    return r;
  };

  it('matches on what the sheet said, keeps the edit while the sheet still says that, and lets a sheet change win', async () => {
    await importRows(c, [{ ...person(4, ['conference', 'lunch']), email: 'typo4' }]);
    const id = (await env.DB.prepare("SELECT id FROM attendees WHERE name = 'Person 004'").first<{ id: number }>())!.id;
    const d = await detail(id);
    expect(d.email).toBe(''); // "typo4" is not an address
    await edit(id, d, { email: 'person4@gmail.com', institution: 'South College' });

    // The import page compares the sheet with what the sheet said before, so the row looks unchanged.
    const { people } = await c.get<{ people: PersonRow[] }>('/api/admin/upload/people');
    const row = people.find((p) => p[0] === id)!;
    expect([row[1], row[4]]).toEqual(['', 'Test College']);

    // A sheet that changed something else (the phone) keeps the edited email and college.
    expect(await update([sheetRow(id, '', '9222222222')])).toEqual({ updated: 1 });
    expect(await detail(id)).toMatchObject({ email: 'person4@gmail.com', institution: 'South College', phone: '9222222222' });
    const key = await env.DB.prepare('SELECT match_key FROM attendees WHERE id = ?1').bind(id).first<{ match_key: string }>();
    expect(key!.match_key).toBe(personKey('person4@gmail.com', 'Person 004', '9222222222'));

    // Once the sheet has its own (new) email, the sheet wins and the edit is forgotten.
    await update([sheetRow(id, 'person4@sheet.in', '9222222222')]);
    expect((await detail(id)).email).toBe('person4@sheet.in');
    const left = await env.DB.prepare('SELECT sheet_json FROM attendees WHERE id = ?1').bind(id).first<{ sheet_json: string | null }>();
    expect(JSON.parse(left!.sheet_json!)).toEqual({ institution: 'Test College' });
    // The new address waits for Send new emails like any other.
    expect((await detail(id)).mailHeld).toBe(true);
  });

  it('forgets an edit that is put back to what the sheet says', async () => {
    const id = (await env.DB.prepare("SELECT id FROM attendees WHERE name = 'Person 004'").first<{ id: number }>())!.id;
    await edit(id, await detail(id), { institution: 'Test College' });
    const row = await env.DB.prepare('SELECT sheet_json FROM attendees WHERE id = ?1').bind(id).first<{ sheet_json: string | null }>();
    expect(row!.sheet_json).toBeNull();
  });
});

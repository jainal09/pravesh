import { env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import type { PersonRow, RegistrantDetail, RegistrantPage, Stats } from '../../src/shared/api';
import { KIND_BIT, type Kind } from '../../src/shared/core';
import { adminClient, importRows, meta, person, type Client } from './helpers';

// 60 people: everyone has lunch; even ones the quiz; every third one the conference.
const regsFor = (i: number): Kind[] => ['lunch', ...(i % 2 === 0 ? ['quiz' as const] : []), ...(i % 3 === 0 ? ['conference' as const] : [])];
const first = Array.from({ length: 60 }, (_, i) => person(i + 1, regsFor(i + 1), { 'T-shirt': i % 2 ? 'M' : 'L' }));
const extra = Array.from({ length: 10 }, (_, i) => person(i + 61, ['breakfast', 'high_tea']));

let c: Client;
beforeAll(async () => {
  c = await adminClient();
});

describe('Excel import (acceptance 1)', () => {
  it('imports new rows, then skips them all on re-upload, then adds exactly the 10 new ones', async () => {
    const a = await importRows(c, first);
    expect(a.inserted).toBe(60);
    expect(a.upload).toMatchObject({ filename: 'registrations.xlsx', total: 60, newRows: 60, skipped: 0, by: 'boss' });

    const again = await importRows(c, first);
    expect(again.inserted).toBe(0);
    expect(again.skipped).toBe(60);
    expect(again.upload).toMatchObject({ newRows: 0, skipped: 60 });

    const plus = await importRows(c, [...first, ...extra], 'registrations-plus10.xlsx');
    expect(plus.inserted).toBe(10);
    expect(plus.upload).toMatchObject({ total: 70, newRows: 10, skipped: 60 });

    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM attendees').first<{ n: number }>();
    expect(n!.n).toBe(70);
    const tokens = await env.DB.prepare('SELECT COUNT(DISTINCT token) AS n FROM attendees').first<{ n: number }>();
    expect(tokens!.n).toBe(70);

    const { uploads } = await c.get('/api/admin/uploads');
    expect(uploads.map((u: { newRows: number }) => u.newRows)).toEqual([10, 0, 60]);
  });

  it('lists everyone already imported, for matching in the browser', async () => {
    const { people } = await c.get<{ people: PersonRow[] }>('/api/admin/upload/people');
    expect(people).toHaveLength(70);
    const p1 = people.find((p) => p[1] === 'person1@example.com')!;
    expect(p1.slice(1, 6)).toEqual(['person1@example.com', 'Person 001', '9000000001', 'Test College', KIND_BIT.lunch]);
    expect(JSON.parse(p1[6])).toMatchObject({ 'Full name': 'Person 001' });
  });

  it('remembers the column mapping', async () => {
    const { mapping } = await c.get('/api/admin/upload/mapping');
    expect(mapping.fields.email.column).toBe('Email address');
  });

  it('skips rows without a name and counts the same person once in one chunk', async () => {
    const { uploadId } = await c.post('/api/admin/upload/start', { filename: 'bad.xlsx', total: 3, skipped: 0, invalid: 0, mapping: null });
    const r = await c.post('/api/admin/upload/rows', {
      uploadId,
      rows: [
        { email: 'x@example.com', name: '  ', regs: 0, raw: {} },
        { email: 'dup@example.com', name: 'First Dup', regs: KIND_BIT.quiz, raw: {} },
        { email: 'DUP@example.com', name: 'dup  FIRST', regs: 0, raw: {} },
      ],
    });
    expect(r).toEqual({ inserted: 1, skipped: 2 });
    const row = await env.DB.prepare("SELECT name FROM attendees WHERE email = 'dup@example.com'").first<{ name: string }>();
    expect(row!.name).toBe('First Dup');
    await c.post('/api/admin/upload/finish', { uploadId });
  });

  it('keeps the counters the dashboard reads in step', async () => {
    expect(await meta('attendees_total')).toBe('71');
    const reg = JSON.parse(await meta('reg_counts'));
    expect(reg).toEqual({ quiz: 31, conference: 20, breakfast: 10, morning_tea: 0, lunch: 60, high_tea: 10 });
    const elig = JSON.parse(await meta('elig_counts'));
    expect(elig.lunch).toEqual({ '0': 60 });
    expect(elig.quiz).toEqual({ '0': 31 });

    const s = await c.get<Stats>('/api/admin/stats');
    expect(s.total).toBe(71);
    expect(s.registered).toEqual({ quiz: 31, conference: 20, breakfast: 10, morning_tea: 0, lunch: 60, high_tea: 10 });
  });
});

describe('registrants list and detail', () => {
  it('pages through everyone sorted by name', async () => {
    const p1 = await c.get<RegistrantPage>('/api/admin/registrants');
    expect(p1).toMatchObject({ page: 1, pageSize: 50, total: 71 });
    expect(p1.rows).toHaveLength(50);
    const names = p1.rows.map((r) => r.name);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
    expect(p1.rows[0]).toMatchObject({ checkedIn: false, emailed: false });
    const p2 = await c.get<RegistrantPage>('/api/admin/registrants?page=2');
    expect(p2.rows).toHaveLength(21);
    expect(new Set([...p1.rows, ...p2.rows].map((r) => r.id)).size).toBe(71);
  });

  it('filters by event', async () => {
    const quiz = await c.get<RegistrantPage>('/api/admin/registrants?event=quiz');
    expect(quiz.total).toBe(31);
    expect(quiz.rows.every((r) => (r.regs & KIND_BIT.quiz) !== 0)).toBe(true);
    const tea = await c.get<RegistrantPage>('/api/admin/registrants?event=high_tea');
    expect(tea.total).toBe(10);
    expect(tea.rows).toHaveLength(10);
  });

  it('searches name and email, combined with the event filter and pages', async () => {
    const byName = await c.get<RegistrantPage>('/api/admin/registrants?q=person%20007');
    expect(byName.total).toBe(1);
    expect(byName.rows[0].email).toBe('person7@example.com');

    const byEmail = await c.get<RegistrantPage>('/api/admin/registrants?q=PERSON6');
    // person6, person60..69
    expect(byEmail.total).toBe(11);

    const both = await c.get<RegistrantPage>('/api/admin/registrants?q=person6&event=breakfast');
    expect(both.total).toBe(9); // 61..69
    expect(both.rows.every((r) => (r.regs & KIND_BIT.breakfast) !== 0)).toBe(true);

    const all = await c.get<RegistrantPage>('/api/admin/registrants?q=example.com&page=2');
    expect(all.total).toBe(71);
    expect(all.rows).toHaveLength(21);
    const past = await c.get<RegistrantPage>('/api/admin/registrants?q=example.com&page=9');
    expect(past).toMatchObject({ total: 71, rows: [] });

    const wild = await c.get<RegistrantPage>('/api/admin/registrants?q=%25');
    expect(wild.total).toBe(0);
  });

  it('finds a person by the registration code on their pass', async () => {
    const { rows } = await c.get<RegistrantPage>('/api/admin/registrants?q=person6@');
    const id = rows[0].id;
    for (const q of [String(id).padStart(4, '0'), `%23${id}`]) {
      const r = await c.get<RegistrantPage>(`/api/admin/registrants?q=${q}`);
      expect(r.rows.map((x) => x.id)).toContain(id);
    }
  });

  it('shows the whole Excel row, eligibility, pass link and upload in the detail', async () => {
    const { rows } = await c.get<RegistrantPage>('/api/admin/registrants?q=person6@');
    const d = await c.get<RegistrantDetail>(`/api/admin/registrants/${rows[0].id}`);
    expect(d).toMatchObject({
      name: 'Person 006',
      email: 'person6@example.com',
      phone: '9000000006',
      institution: 'Test College',
      regs: KIND_BIT.lunch | KIND_BIT.quiz | KIND_BIT.conference,
      raw: { 'Full name': 'Person 006', 'T-shirt': 'M', Events: 'lunch, quiz, conference' },
      emailedAt: null,
      history: [],
    });
    expect(d.passUrl).toBe(`https://pravesh.test/p/${d.token}`);
    expect(d.eligibility.map((e) => e.kind).sort()).toEqual(['conference', 'lunch', 'quiz']);
    expect(d.upload).toMatchObject({ filename: 'registrations.xlsx' });
    await c.get('/api/admin/registrants/99999', 404);
  });
});

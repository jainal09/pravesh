// Adding someone by hand at the counter: a pass straight away, marked as added by hand everywhere.
import { SELF } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import type { AddedPerson, PersonRow, RegistrantDetail, RegistrantPage, Stats } from '../../src/shared/api';
import { KIND_BIT } from '../../src/shared/core';
import { BASE, Client, adminClient, importRows, meta, person } from './helpers';

const conf = KIND_BIT.conference | 28;
let c: Client;
let walkIn: AddedPerson;

beforeAll(async () => {
  c = await adminClient('desk-admin', 'correct horse battery');
  await importRows(c, [person(1, ['conference', 'lunch'])]);
});

describe('adding a person by hand', () => {
  it('adds them with a working pass, counted like everyone else', async () => {
    const r = await c.post<{ person: AddedPerson }>('/api/admin/registrants', {
      name: 'Walk In', email: 'Walk.In@gmail.con', phone: '+91 90000 00077', institution: 'North College', regs: conf,
      raw: { 'Full name': 'Walk In', 'Registration Type': 'Only Conference' },
    });
    walkIn = r.person;
    expect(walkIn).toMatchObject({ name: 'Walk In', email: 'walk.in@gmail.com' });
    expect((await SELF.fetch(walkIn.passUrl.replace(/^https?:\/\/[^/]+/, BASE))).status).toBe(200);
    expect(await meta('attendees_total')).toBe('2');
    expect(JSON.parse(await meta('reg_counts')).conference).toBe(2);
    const s = await c.get<Stats>('/api/admin/stats');
    expect(s).toMatchObject({ total: 2, byHand: 1 });
  });

  it('is marked as added by hand, with who added them', async () => {
    const d = await c.get<RegistrantDetail>(`/api/admin/registrants/${walkIn.id}`);
    expect(d.byHand).toEqual({ by: 'desk-admin' });
    expect(d.upload).toBeNull();
    expect(d.raw['Registration Type']).toBe('Only Conference');
    expect(d.eligibility.map((e) => e.kind).sort()).toEqual(['breakfast', 'conference', 'high_tea', 'lunch']);
    const list = await c.get<RegistrantPage>('/api/admin/registrants');
    expect(list.rows.map((r) => [r.name, r.byHand])).toEqual([['Person 001', false], ['Walk In', true]]);
    expect((await c.get<RegistrantPage>('/api/admin/registrants?source=hand')).rows.map((r) => r.name)).toEqual(['Walk In']);
    expect((await c.get<RegistrantPage>('/api/admin/registrants?source=sheet')).rows.map((r) => r.name)).toEqual(['Person 001']);
    const csv = await (await c.req('GET', '/api/admin/export/registrations.csv')).text();
    expect(csv.split('\n')[0]).toContain('added,added_by');
    expect(csv).toContain('by hand,desk-admin');
  });

  it('refuses the same name and email, and asks before adding a look-alike', async () => {
    const same = await c.post('/api/admin/registrants', { name: 'walk  in', email: 'walk.in@gmail.com', regs: conf }, 409);
    expect(same.matches.map((m: { id: number }) => m.id)).toEqual([walkIn.id]);
    await c.post('/api/admin/registrants', { name: 'walk in', email: 'walk.in@gmail.com', regs: conf, confirm: true }, 409);
    const phone = await c.post('/api/admin/registrants', { name: 'Someone Else', phone: '9000000077', regs: conf }, 409);
    expect(phone.matches[0]).toMatchObject({ id: walkIn.id, why: 'same phone' });
    const ok = await c.post<{ person: AddedPerson }>('/api/admin/registrants', { name: 'Someone Else', phone: '9000000077', regs: conf, confirm: true });
    expect(ok.person.email).toBe('');
  });

  it('checks the input', async () => {
    await c.post('/api/admin/registrants', { name: '', regs: conf }, 400);
    await c.post('/api/admin/registrants', { name: 'X Y', regs: 0 }, 400);
    await c.post('/api/admin/registrants', { name: 'X Y', email: 'not an email', regs: conf }, 400);
  });

  it('a later sheet upload matches them and never lists them as missing', async () => {
    const { people } = await c.get<{ people: PersonRow[] }>('/api/admin/upload/people');
    expect(people.map((p) => [p[2], p[7]])).toEqual([['Person 001', 0], ['Walk In', 1], ['Someone Else', 1]]);
  });
});

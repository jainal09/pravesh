// Registrants list filters: college, status and the sheet's own category columns.
import { beforeAll, describe, expect, it } from 'vitest';
import type { ImportRow, RegistrantFacets, RegistrantPage, ScanResponse, Team } from '../../src/shared/api';
import { KIND_BIT } from '../../src/shared/core';
import { Client, adminClient, createDay, openWindow, uid } from './helpers';

const conf = KIND_BIT.conference | 28;
const quiz = conf | KIND_BIT.quiz;
const person = (i: number, college: string, type: string, cat: string, batch: string, email = `p${i}@x.in`): ImportRow => ({
  name: `Person ${i}`, email, phone: `90000000${String(i).padStart(2, '0')}`, institution: college, regs: type === 'Quiz + Conference' ? quiz : conf,
  raw: { 'Registration Type': type, 'Quiz Category': cat, 'Participant Name': `Person ${i}`, Batch: batch, 'College Name': college, 'Email Address': email },
});

let c: Client;
const get = (qs: string) => c.get<RegistrantPage>(`/api/admin/registrants?${qs}`);
const names = (p: RegistrantPage) => p.rows.map((r) => r.name);

beforeAll(async () => {
  c = await adminClient();
  const rows = [
    person(1, 'North College', 'Quiz + Conference', 'Junior Quiz', 'IV BPT'),
    person(2, 'North College', 'Quiz + Conference', 'Senior Quiz', 'II MPT'),
    person(3, 'North College', 'Only Conference', '', ''),
    person(4, 'South College', 'Quiz + Conference', 'Junior Quiz', 'IV BPT'),
    person(5, 'South College', 'Only Conference', '', '', ''),
  ];
  const { uploadId } = await c.post('/api/admin/upload/start', {
    filename: 'sheet.xlsx', total: 5, skipped: 0, invalid: 0,
    mapping: { fields: { name: { column: 'Participant Name', mode: 'text' }, email: { column: 'Email Address', mode: 'text' }, institution: { column: 'College Name', mode: 'text' } } },
  });
  await c.post('/api/admin/upload/rows', { uploadId, rows });
  await c.post('/api/admin/upload/finish', { uploadId });
  // Person 1 checks in.
  const day = await createDay(c);
  const lunch = await openWindow(c, day.id, 'lunch', false, 'Lunch');
  const { rows: [p1] } = await get('q=Person%201');
  const tok = await c.get(`/api/admin/registrants/${p1.id}`);
  const r = await c.post<ScanResponse>('/api/scan', { scanId: uid('s'), token: tok.token, checkpointId: lunch.id, deviceId: 'd', clientTime: Date.now() });
  expect(r.result).toBe('ok');
});

describe('registrants filters', () => {
  it('lists the colleges and the sheet columns with a few values, in sheet order', async () => {
    const f = await c.get<RegistrantFacets>('/api/admin/registrants/facets');
    expect(f.colleges).toEqual([{ value: 'North College', n: 3 }, { value: 'South College', n: 2 }]);
    expect(f.categories.map((x) => x.column)).toEqual(['Registration Type', 'Quiz Category', 'Batch']);
    expect(f.categories[0].values).toEqual([{ value: 'Only Conference', n: 2 }, { value: 'Quiz + Conference', n: 3 }]);
  });

  it('filters by college, and shows the college on each row', async () => {
    const p = await get(`college=${encodeURIComponent('North College')}`);
    expect(p.total).toBe(3);
    expect(p.rows.every((r) => r.institution === 'North College')).toBe(true);
  });

  it('filters by a sheet column, combined with the college and the event', async () => {
    expect(names(await get('f.Batch=IV%20BPT'))).toEqual(['Person 1', 'Person 4']);
    expect(names(await get(`f.Batch=IV%20BPT&college=${encodeURIComponent('South College')}`))).toEqual(['Person 4']);
    expect((await get(`f.${encodeURIComponent('Registration Type')}=Only%20Conference&event=quiz`)).total).toBe(0);
    expect(names(await get(`f.${encodeURIComponent('Quiz Category')}=Senior%20Quiz`))).toEqual(['Person 2']);
  });

  it('filters by status', async () => {
    expect(names(await get('status=in'))).toEqual(['Person 1']);
    expect((await get('status=out')).total).toBe(4);
    expect(names(await get('status=no_email'))).toEqual(['Person 5']);
    expect((await get('status=not_emailed')).total).toBe(4);
    expect((await get('status=bogus')).total).toBe(5);
  });

  it('sorts by any column, both ways, with empty values last and the name breaking ties', async () => {
    expect(names(await get(''))).toEqual(['Person 1', 'Person 2', 'Person 3', 'Person 4', 'Person 5']);
    expect(names(await get('sort=-name'))).toEqual(['Person 5', 'Person 4', 'Person 3', 'Person 2', 'Person 1']);
    expect(names(await get('sort=-college'))).toEqual(['Person 4', 'Person 5', 'Person 1', 'Person 2', 'Person 3']);
    // Person 5 has no email: last both ways.
    expect(names(await get('sort=email')).at(-1)).toBe('Person 5');
    expect(names(await get('sort=-email'))).toEqual(['Person 4', 'Person 3', 'Person 2', 'Person 1', 'Person 5']);
    // Conference only first, then quiz; the other way round with -.
    expect(names(await get('sort=registered'))).toEqual(['Person 3', 'Person 5', 'Person 1', 'Person 2', 'Person 4']);
    expect(names(await get('sort=-registered'))).toEqual(['Person 1', 'Person 2', 'Person 4', 'Person 3', 'Person 5']);
    // Not checked in first; latest check-in first with -.
    expect(names(await get('sort=checked_in'))).toEqual(['Person 2', 'Person 3', 'Person 4', 'Person 5', 'Person 1']);
    expect(names(await get('sort=-checked_in'))[0]).toBe('Person 1');
    // Sorting works with filters, and the CSV follows it.
    expect(names(await get(`sort=-name&college=${encodeURIComponent('North College')}`))).toEqual(['Person 3', 'Person 2', 'Person 1']);
    const csv = await (await c.req('GET', '/api/admin/registrants.csv?sort=-name')).text();
    expect(csv.split('\n').slice(1, 3).map((l) => l.split(',')[1])).toEqual(['Person 5', 'Person 4']);
    // Anything else is ignored, never put into SQL.
    expect(names(await get('sort=a.id;DROP%20TABLE%20attendees'))).toEqual(['Person 1', 'Person 2', 'Person 3', 'Person 4', 'Person 5']);
  });

  it('pages a filtered list and keeps the total', async () => {
    const p = await get(`college=${encodeURIComponent('North College')}&page=9`);
    expect(p).toMatchObject({ total: 3, rows: [] });
  });
});

describe('teams', () => {
  it('lists each team with who checked in at a window', async () => {
    const day = (await c.get('/api/checkpoints')).days[0];
    const quizWin = await openWindow(c, day.id, 'quiz', false, 'Quiz registration');
    const { uploadId } = await c.post('/api/admin/upload/start', { filename: 't.xlsx', total: 2, skipped: 0, invalid: 0, mapping: null });
    await c.post('/api/admin/upload/rows', {
      uploadId,
      rows: [
        { ...person(11, 'North College', 'Quiz + Conference', 'Junior Quiz', 'IV BPT'), team: 'Team 7' },
        { ...person(12, 'North College', 'Quiz + Conference', 'Junior Quiz', 'IV BPT'), team: 'Team 7' },
        { ...person(13, 'North College', 'Quiz + Conference', 'Junior Quiz', 'IV BPT'), team: 'Team 10' },
      ],
    });
    await c.post('/api/admin/upload/finish', { uploadId });
    const p11 = (await get('q=Person%2011')).rows[0];
    const tok = (await c.get(`/api/admin/registrants/${p11.id}`)).token;
    await c.post('/api/scan', { scanId: uid('s'), token: tok, checkpointId: quizWin.id, deviceId: 'd', clientTime: Date.now() });
    const { teams } = await c.get<{ teams: Team[] }>(`/api/admin/teams?at=${quizWin.id}`);
    expect(teams.map((t) => [t.team, t.category, t.members.map((m) => [m.name, !!m.at])])).toEqual([
      ['Team 7', 'Junior Quiz', [['Person 11', true], ['Person 12', false]]],
      ['Team 10', 'Junior Quiz', [['Person 13', false]]],
    ]);
    expect((await c.get(`/api/admin/registrants/${p11.id}`)).team).toBe('Team 7');
  });
});

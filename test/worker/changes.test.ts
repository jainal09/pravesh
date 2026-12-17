// The Changes list on the Data page: who changed which setting, in plain words.
import { describe, expect, it } from 'vitest';
import type { ChangesPage, Checkpoint } from '../../src/shared/api';
import { adminClient, createDay, importRows, person } from './helpers';

describe('changes list', () => {
  it('records window, account, practice clock, test pass and people changes, newest first', async () => {
    const admin = await adminClient('organiser1');
    const latest = async () => (await admin.get<ChangesPage>('/api/admin/changes')).changes;
    const day = await createDay(admin, '2026-12-18', 'Conference day');
    const lunch = await admin.post<Checkpoint>('/api/admin/checkpoints', { dayId: day.id, kind: 'lunch', startTime: '12:30', endTime: '14:00' });
    expect((await latest())[0]).toMatchObject({ by: 'organiser1', what: 'Added window Lunch (Conference day), 12:30–14:00, for Lunch registrants' });

    // An edit says what changed, with the old value.
    const body = { dayId: day.id, kind: 'lunch', label: 'Lunch', startTime: '12:30', endTime: '13:30', tagline: 'Enjoy' };
    await admin.put(`/api/admin/checkpoints/${lunch.id}`, body);
    expect((await latest())[0].what).toBe('Lunch (Conference day): ends 13:30 (was 14:00); tag line added');
    // Saving without a change adds nothing.
    const before = (await latest()).length;
    await admin.put(`/api/admin/checkpoints/${lunch.id}`, body);
    expect(await latest()).toHaveLength(before);
    await admin.put(`/api/admin/checkpoints/${lunch.id}`, { ...body, everyone: true });
    expect((await latest())[0].what).toBe('Lunch (Conference day): who can check in: everyone (was Lunch registrants)');

    await admin.put('/api/admin/practice', { at: lunch.start + 60_000, cp: lunch.id });
    expect((await latest())[0].what).toMatch(/^Practice clock on: .* \(during Lunch \(Conference day\)\)$/);
    await admin.put('/api/admin/practice', { at: null });
    expect((await latest())[0].what).toBe('Practice clock off');

    const { account } = await admin.post('/api/admin/accounts', { username: 'helper2', role: 'volunteer' });
    await admin.put(`/api/admin/accounts/${account.id}`, { disabled: true });
    await admin.del(`/api/admin/accounts/${account.id}`);
    const t = await admin.post('/api/admin/test-people', { name: 'Test: Demo', regs: 31 });
    await admin.post('/api/admin/test-people/reset', { id: t.person.id });

    await importRows(admin, [person(1, ['conference', 'lunch'])]);
    const id = (await admin.get('/api/admin/registrants')).rows[0].id;
    await admin.post(`/api/admin/registrants/${id}/cancel`, { reason: 'Not coming' });
    await admin.post(`/api/admin/registrants/${id}/restore`);
    await admin.del(`/api/admin/checkpoints/${lunch.id}`);

    const lines = (await latest()).slice(0, 8).map((x) => x.what);
    expect(lines[0]).toBe('Deleted window Lunch (Conference day) (kept; can be restored)');
    expect(lines[1]).toMatch(/^Restored .+ \(code QC-\d{4}\)$/);
    expect(lines[2]).toMatch(/^Cancelled .+ \(code QC-\d{4}\): Not coming$/);
    expect(lines.slice(3)).toEqual([
      'Reset test pass Test: Demo',
      'Added test pass Test: Demo',
      'Deleted account helper2 (volunteer)',
      'Account helper2: disabled',
      'Added account helper2 (volunteer)',
    ]);

    // Older pages carry on from the last line shown.
    const all = await latest();
    const older = await admin.get<ChangesPage>(`/api/admin/changes?before=${all[2].id}`);
    expect(older.changes[0].id).toBe(all[3].id);
  });
});

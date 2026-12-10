// Morning and evening tea are separate events, and a day's windows keep the order organisers drag them into.
import { describe, expect, it } from 'vitest';
import type { Checkpoint, CheckpointsResponse, ScanResponse } from '../../src/shared/api';
import { KIND_BIT } from '../../src/shared/core';
import { adminClient, createDay, importRows, person, today, tokenOf, uid } from './helpers';

describe('window order and the two teas', () => {
  it('saves the dragged order for everyone, puts new windows last, and refuses a stale order', async () => {
    const admin = await adminClient('orderer');
    const day = await createDay(admin, today(), 'Conference day');
    const add = (kind: string, startTime: string, endTime: string) =>
      admin.post<Checkpoint>('/api/admin/checkpoints', { dayId: day.id, kind, startTime, endTime });
    const morning = await add('morning_tea', '00:00', '23:59');
    const breakfast = await add('breakfast', '07:45', '09:20');
    const evening = await add('high_tea', '15:15', '16:15');
    const ours = async () => (await admin.get<CheckpointsResponse>('/api/checkpoints')).checkpoints.filter((c) => c.dayId === day.id);

    // Not arranged yet: by time.
    expect((await ours()).map((c) => c.label)).toEqual(['Morning tea', 'Breakfast', 'Evening tea']);
    await admin.put(`/api/admin/days/${day.id}/order`, { ids: [breakfast.id, evening.id, morning.id] });
    expect((await ours()).map((c) => c.id)).toEqual([breakfast.id, evening.id, morning.id]);

    // A window added to an arranged day goes last.
    const lunch = await add('lunch', '12:45', '14:30');
    expect((await ours()).map((c) => c.id)).toEqual([breakfast.id, evening.id, morning.id, lunch.id]);

    // An order that does not list exactly this day's windows is refused.
    await admin.put(`/api/admin/days/${day.id}/order`, { ids: [breakfast.id, evening.id, morning.id] }, 409);
    await admin.put(`/api/admin/days/${day.id}/order`, { ids: [breakfast.id, breakfast.id] }, 400);
    const changes = (await admin.get('/api/admin/changes')).changes;
    expect(changes.some((x: { what: string }) => x.what === 'Conference day: windows put in this order: Breakfast, Evening tea, Morning tea')).toBe(true);

    // Morning tea checks in people registered for it, and turns away those who are not.
    await importRows(admin, [person(1, ['conference', 'morning_tea']), person(2, ['conference', 'high_tea'])]);
    const scan = async (email: string) =>
      (await admin.post<ScanResponse>('/api/scan', { scanId: uid('scan'), token: await tokenOf(email), checkpointId: morning.id, deviceId: 'p', clientTime: Date.now() })).result;
    expect(await scan('person1@example.com')).toBe('ok');
    expect(await scan('person2@example.com')).toBe('not_eligible');
    expect(KIND_BIT.morning_tea).toBe(32);
  });
});

// Super admins: only they can delete or restore days and windows, delete all data and manage accounts.
import { describe, expect, it } from 'vitest';
import type { Account, Me } from '../../src/shared/api';
import { Client, createDay, openWindow, seedAccount, today } from './helpers';

async function login(username: string, isSuper: boolean): Promise<Client> {
  await seedAccount(username, 'correct horse battery', 'admin', isSuper);
  const c = new Client();
  await c.login(username, 'correct horse battery');
  return c;
}

describe('super admins', () => {
  it('lets only a super admin do destructive things; a normal admin keeps everyday work', async () => {
    const boss = await login('boss-super', true);
    const plain = await login('plain-admin', false);
    expect((await boss.get<Me>('/api/me')).super).toBe(true);
    expect((await plain.get<Me>('/api/me')).super).toBe(false);

    const day = await createDay(plain, today(), 'Day S'); // adding and editing are everyday work
    const cp = await openWindow(plain, day.id, 'lunch');
    const no = (r: { error: string }) => expect(r.error).toBe('Only a super admin can do this.');

    no(await plain.del(`/api/admin/checkpoints/${cp.id}`, 403));
    no(await plain.del(`/api/admin/days/${day.id}`, 403));
    no(await plain.post(`/api/admin/days/${day.id}/restore`, {}, 403));
    no(await plain.post(`/api/admin/checkpoints/${cp.id}/restore`, {}, 403));
    no(await plain.post('/api/admin/purge', { confirm: 'DELETE' }, 403));
    no(await plain.post('/api/admin/accounts', { username: 'sneaky2', role: 'admin' }, 403));
    const list = (await plain.get<{ accounts: Account[] }>('/api/admin/accounts')).accounts; // seeing who has access is fine
    const bossId = list.find((a) => a.username === 'boss-super')!.id;
    expect(list.find((a) => a.username === 'boss-super')!.super).toBe(true);
    no(await plain.post(`/api/admin/accounts/${bossId}/reset`, { password: 'taken over 12345' }, 403));
    no(await plain.put(`/api/admin/accounts/${bossId}`, { disabled: true }, 403));
    no(await plain.post(`/api/admin/accounts/${bossId}/logout-all`, {}, 403));
    no(await plain.del(`/api/admin/accounts/${bossId}`, 403));
    // Their own password and sessions stay theirs to change.
    await plain.post('/api/me/password', { current: 'correct horse battery', next: 'a new long secret' });

    // The super admin can do all of it.
    await boss.del(`/api/admin/checkpoints/${cp.id}`);
    await boss.post(`/api/admin/checkpoints/${cp.id}/restore`);
    await boss.del(`/api/admin/days/${day.id}`);
    await boss.post(`/api/admin/days/${day.id}/restore`);
  });

  it('makes and unmakes super admins, never a volunteer, and never removes your own', async () => {
    const boss = await login('boss-two', true);
    const { account } = await boss.post<{ account: Account }>('/api/admin/accounts', { username: 'helper-s', role: 'admin', password: 'helper password 1' });
    expect(account.super).toBe(false);
    expect((await boss.put<{ account: Account }>(`/api/admin/accounts/${account.id}`, { super: true })).account.super).toBe(true);
    // A volunteer is never a super admin.
    expect((await boss.put<{ account: Account }>(`/api/admin/accounts/${account.id}`, { role: 'volunteer' })).account.super).toBe(false);
    expect((await boss.put<{ account: Account }>(`/api/admin/accounts/${account.id}`, { role: 'admin' })).account.super).toBe(false);
    const me = (await boss.get<{ accounts: Account[] }>('/api/admin/accounts')).accounts.find((a) => a.username === 'boss-two')!;
    const r = await boss.put(`/api/admin/accounts/${me.id}`, { super: false }, 400);
    expect(r.error).toMatch(/stop being a super admin/);
    expect((await boss.get('/api/admin/changes')).changes.map((x: { what: string }) => x.what)).toContain('Account helper-s: made a super admin');
  });
});

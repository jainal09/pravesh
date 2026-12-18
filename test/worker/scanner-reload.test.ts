import { SELF } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import { SCANNER_VERSION } from '../../src/shared/core';
import { BASE, Client, seedAccount } from './helpers';

let vol: Client;

beforeAll(async () => {
  await seedAccount('reloadvol', 'reload volunteer password', 'volunteer');
  vol = new Client();
  await vol.login('reloadvol', 'reload volunteer password');
});

const windowList = (headers: Record<string, string>) =>
  SELF.fetch(`${BASE}/api/checkpoints`, { headers: { origin: BASE, cookie: vol.cookie, ...headers } });

describe('a scanner page left open from before a scanner change', () => {
  it('is sent through the login page to reload, once; current scanner pages and other pages are not', async () => {
    // Not the scanner (the dashboard, or no page at all): never sent away.
    expect((await windowList({ referer: `${BASE}/admin` })).status).toBe(200);
    expect((await windowList({})).status).toBe(200);
    // A scanner page running the current version: as usual.
    expect((await windowList({ referer: `${BASE}/scan`, 'x-pv-scanner': String(SCANNER_VERSION) })).status).toBe(200);

    // An older scanner page: "log in again" (the login page forwards it straight back), and a cookie.
    const old = await windowList({ referer: `${BASE}/scan` });
    expect(old.status).toBe(401);
    expect(old.headers.get('set-cookie')).toContain(`pv_reloaded=${SCANNER_VERSION}`);
    // Back from the login page but somehow still old: let through, so it can never loop.
    const again = await windowList({ referer: `${BASE}/scan`, cookie: `${vol.cookie}; pv_reloaded=${SCANNER_VERSION}` });
    expect(again.status).toBe(200);
  });
});

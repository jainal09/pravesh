// Service worker for attendee passes (scope /p/).
// Pass navigations are network-first with a 3.5 s timeout, then the saved copy. Nothing else is cached.

import { OFFLINE_ATTR, PASS_CACHE, passKey } from './pass/offline';

interface PassFetchEvent extends Event {
  request: Request;
  respondWith(r: Promise<Response>): void;
  waitUntil(p: Promise<unknown>): void;
}
interface Scope {
  addEventListener(type: 'install' | 'activate', fn: (e: PassFetchEvent) => void): void;
  addEventListener(type: 'fetch', fn: (e: PassFetchEvent) => void): void;
  skipWaiting(): Promise<void>;
  clients: { claim(): Promise<void> };
}

const sw = self as unknown as Scope;
const TIMEOUT = 3500;

sw.addEventListener('install', () => void sw.skipWaiting());
sw.addEventListener('activate', (e) => e.waitUntil(sw.clients.claim()));

sw.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.mode !== 'navigate' || req.method !== 'GET' || !url.pathname.startsWith('/p/')) return;
  const key = passKey(url);

  let save: Promise<unknown> = Promise.resolve();
  const net = fetch(req).then((res) => {
    if (res.status >= 500) throw new Error('server');
    if (res.ok) {
      const copy = res.clone(); // clone now, before the page starts reading the body
      save = caches.open(PASS_CACHE).then((c) => c.put(key, copy));
    }
    return res;
  });
  e.waitUntil(net.then(() => save).catch(() => {}));

  e.respondWith(
    Promise.race([net, new Promise<never>((_, fail) => setTimeout(fail, TIMEOUT))]).catch(async () => {
      const hit = await caches.match(key);
      if (!hit) return net;
      const html = (await hit.text()).replace('<html', `<html ${OFFLINE_ATTR}`);
      return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    }),
  );
});

// ---------- Manual check-in (scope /manual) ----------
// The laptop must reopen /manual with no network, so the page is network-first with a saved copy,
// and its hashed (immutable) bundles are served from the cache. The page itself fills the cache on
// its first online load (see manual.ts), because a service worker misses the very first load.

const MANUAL_CACHE = 'pv-manual-v1';

sw.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;

  if (req.mode === 'navigate' && /^\/manual(\.html|\/)?$/.test(url.pathname)) {
    e.respondWith(
      Promise.race([
        fetch(req).then(async (res) => {
          if (res.ok) {
            const body = await res.clone().blob();
            const c = await caches.open(MANUAL_CACHE);
            await c.put('/manual', new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' } }));
          }
          return res;
        }),
        new Promise<never>((_, fail) => setTimeout(fail, 3000)),
      ]).catch(async () => {
        const hit = await caches.match('/manual', { cacheName: MANUAL_CACHE });
        // Rebuild the response: a cached redirect cannot answer a navigation.
        return hit
          ? new Response(await hit.blob(), { headers: { 'content-type': 'text/html; charset=utf-8' } })
          : fetch(req);
      }),
    );
    return;
  }

  if (url.pathname.startsWith('/assets/')) {
    e.respondWith(
      caches.match(req, { cacheName: MANUAL_CACHE }).then(
        (hit) =>
          hit ??
          fetch(req).then(async (res) => {
            if (res.ok) await (await caches.open(MANUAL_CACHE)).put(req, res.clone());
            return res;
          }),
      ),
    );
  }
});

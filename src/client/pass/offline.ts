// Shared by the pass page and the service worker: where the saved pass lives.

export const PASS_CACHE = 'pv-pass-1';

/** One cache entry per pass, keyed without query or hash. */
export const passKey = (u: { origin: string; pathname: string }) => u.origin + u.pathname;

/** Added to <html> when the service worker answers from the cache. */
export const OFFLINE_ATTR = 'data-off';

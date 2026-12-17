// Approximate request counting without a D1 write per request.
// Each isolate keeps counts in memory and flushes them every 40 hits or 30 seconds.
// Counts held by an isolate that gets evicted are lost, so the panel is a lower bound.

let pending = new Map<string, number>();
let pendingTotal = 0;
let lastFlush = Date.now();

export const utcDay = (ms = Date.now()) => new Date(ms).toISOString().slice(0, 10);

export function countHit(key: string) {
  pending.set('req', (pending.get('req') ?? 0) + 1);
  if (key !== 'req') pending.set(key, (pending.get(key) ?? 0) + 1);
  pendingTotal++;
}

export function maybeFlush(db: D1Database, waitUntil: (p: Promise<unknown>) => void, force = false) {
  const now = Date.now();
  if (!pendingTotal || (!force && pendingTotal < 40 && now - lastFlush < 30_000)) return;
  const batch = pending;
  pending = new Map();
  pendingTotal = 0;
  lastFlush = now;
  const day = utcDay(now);
  const stmt = db.prepare('INSERT INTO usage (day, key, n) VALUES (?1, ?2, ?3) ON CONFLICT(day, key) DO UPDATE SET n = n + excluded.n');
  waitUntil(db.batch([...batch].map(([k, n]) => stmt.bind(day, k, n))).catch(() => {}));
}

export function usageKey(method: string, path: string): string {
  if (path.startsWith('/p/')) return 'pass';
  if (path.startsWith('/api/pass/')) return 'poll';
  if (path === '/api/scan') return 'scan';
  if (path.startsWith('/api/manual/')) return 'sync';
  if (path.startsWith('/api/admin/')) return 'dash';
  if (path.startsWith('/api/mailer/')) return 'mail';
  return 'req'; // counted in the total only: logins, the scanner's window list, page loads
}

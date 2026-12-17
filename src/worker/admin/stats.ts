// Dashboard numbers. Dashboards poll this, so it only reads counters, small config tables and
// index-bounded slices: never a COUNT over attendees or checkins.

import { Hono } from 'hono';
import type { AppEnv } from '../env';
import type { RecentCheckin, Stats, Usage, WindowStat } from '../../shared/api';
import { KINDS, isKind, type Kind } from '../../shared/core';
import { T, idParam, parseJson } from '../db';
import { utcDay } from '../usage';

export const META_KEYS = ['event_name', 'attendees_total', 'attendees_emailed', 'people_checked_in', 'reg_counts', 'elig_counts'] as const;

export async function readMeta(db: D1Database): Promise<Record<string, string>> {
  const { results } = await db
    .prepare(`SELECT key, value FROM meta WHERE key IN (${META_KEYS.map((k) => `'${k}'`).join(', ')})`)
    .all<{ key: string; value: string }>();
  return Object.fromEntries(results.map((r) => [r.key, r.value]));
}

const recentCols = (c: string) =>
  `${c}.id, ${c}.attendee_id, a.name, a.is_test, ${c}.checkpoint_id, p.kind, p.label, ${T(c)} AS t, ${c}.source, ${c}.device_id, ad.username`;
const recentJoins = 'JOIN attendees a ON a.id = c.attendee_id JOIN checkpoints p ON p.id = c.checkpoint_id AND p.deleted_at IS NULL LEFT JOIN admins ad ON ad.id = c.admin_id';

/** Latest 20 winning check-ins overall. For ok rows updated_at equals server_time, so its index gives the order. */
const RECENT_SQL = `SELECT ${recentCols('c')} FROM
  (SELECT * FROM checkins INDEXED BY checkins_updated WHERE status = 'ok' ORDER BY updated_at DESC LIMIT 20) c ${recentJoins}
  ORDER BY c.updated_at DESC`;

const toRecent = (r: Record<string, unknown>): RecentCheckin => ({
  id: r.id as string,
  attendeeId: r.attendee_id as number,
  name: r.name as string,
  checkpointId: r.checkpoint_id as number,
  kind: r.kind as Kind,
  label: r.label as string,
  time: r.t as number,
  source: r.source === 'manual' ? 'manual' : 'scan',
  by: (r.username as string | null) ?? (r.device_id as string | null) ?? '',
  test: r.is_test ? true : undefined,
});

export function kindCounts(json: string | undefined): Record<Kind, number> {
  const raw = parseJson<Record<string, unknown>>(json, {});
  return Object.fromEntries(KINDS.map((k) => [k, Number(raw[k]) || 0])) as Record<Kind, number>;
}

const stats = new Hono<AppEnv>();

stats.get('/stats', async (c) => {
  const db = c.env.DB;
  const now = Date.now();
  const day = utcDay(now);
  const [meta, cps, recent, flagged, usage, byHand, cancelled] = await db.batch([
    db.prepare(`SELECT key, value FROM meta WHERE key IN (${META_KEYS.map((k) => `'${k}'`).join(', ')})`),
    db.prepare(
      `SELECT c.id, c.day_id, d.date, c.kind, c.label, c.start_at, c.end_at, c.everyone_eligible, c.for_kind, c.for_col, c.for_val, c.for_count, c.ok_count
       FROM checkpoints c JOIN event_days d ON d.id = c.day_id WHERE c.deleted_at IS NULL ORDER BY d.date, c.position, c.start_at, c.id`,
    ),
    db.prepare(RECENT_SQL),
    db.prepare("SELECT COUNT(*) AS n FROM checkins WHERE status = 'duplicate_flagged' AND reviewed_at IS NULL"),
    db.prepare('SELECT key, n FROM usage WHERE day = ?1').bind(day),
    // Few rows, on a partial index.
    db.prepare('SELECT COUNT(*) AS n FROM attendees WHERE added_by IS NOT NULL AND is_test = 0 AND cancelled_at IS NULL'),
    db.prepare('SELECT COUNT(*) AS n FROM attendees WHERE cancelled_at IS NOT NULL AND is_test = 0'),
  ]);
  const m = Object.fromEntries((meta.results as { key: string; value: string }[]).map((r) => [r.key, r.value]));
  const total = Number(m.attendees_total) || 0;
  const elig = parseJson<Record<string, Record<string, number>>>(m.elig_counts, {});

  const windows: WindowStat[] = [];
  for (const r of cps.results as Record<string, unknown>[]) {
    const kind = r.kind as string;
    if (!isKind(kind)) continue;
    const everyone = !!r.everyone_eligible;
    const forKind = isKind(r.for_kind) && r.for_kind !== kind ? r.for_kind : null;
    const forCol = r.for_col && r.for_val ? (r.for_col as string) : null;
    const perDay = elig[forKind ?? kind] ?? {};
    windows.push({
      id: r.id as number,
      dayId: r.day_id as number,
      date: r.date as string,
      kind,
      label: r.label as string,
      start: r.start_at as number,
      end: r.end_at as number,
      everyone,
      forKind,
      forCol,
      forVal: forCol ? (r.for_val as string) : null,
      // A window for one sheet value counts from its cache (kept by the upload and by edits).
      eligible: everyone ? total : forCol ? (r.for_count as number) : (Number(perDay['0']) || 0) + (Number(perDay[String(r.day_id)]) || 0),
      ok: r.ok_count as number,
    });
  }

  const u: Usage = { day, req: 0, pass: 0, poll: 0, scan: 0, sync: 0, dash: 0, mail: 0 };
  for (const r of usage.results as { key: string; n: number }[]) {
    if (r.key in u && r.key !== 'day') (u as unknown as Record<string, number>)[r.key] = r.n;
  }

  c.header('cache-control', 'no-store');
  return c.json<Stats>({
    now,
    eventName: m.event_name ?? '',
    total,
    emailed: Number(m.attendees_emailed) || 0,
    checkedInPeople: Number(m.people_checked_in) || 0,
    byHand: (byHand.results[0] as { n: number } | undefined)?.n ?? 0,
    cancelled: (cancelled.results[0] as { n: number } | undefined)?.n ?? 0,
    flagged: (flagged.results[0] as { n: number } | undefined)?.n ?? 0,
    registered: kindCounts(m.reg_counts),
    windows,
    recent: (recent.results as Record<string, unknown>[]).map(toRecent),
    usage: u,
  });
});

stats.get('/checkpoints/:id/recent', async (c) => {
  const id = idParam(c.req.param('id'));
  const { results } = await c.env.DB.prepare(
    `SELECT ${recentCols('c')} FROM checkins c ${recentJoins}
     WHERE c.checkpoint_id = ?1 AND c.status = 'ok' ORDER BY c.server_time DESC LIMIT 20`,
  ).bind(id).all();
  c.header('cache-control', 'no-store');
  return c.json({ recent: (results as Record<string, unknown>[]).map(toRecent) });
});

export default stats;

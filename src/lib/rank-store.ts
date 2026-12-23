import "server-only";
import { randomUUID } from "node:crypto";
import { env } from "./env";
import { query, read, tx } from "./db-pg";
import { GRID_SIZE, gridPointsPerDay } from "./grid";
import { db, type Scope } from "./store";
import type { ScanFailure, ScanRun, TrackedKeyword } from "./types";

/**
 * Tracked search phrases and scan runs. Supabase mode: the tables of 20261216000000_rank_tracking_foundations.sql.
 * Demo mode: the same records and rules in the JSON store (per-location keys "tracked_keywords" and "visibility_scans").
 * The database connection bypasses Row Level Security, so every statement here names the user and the location.
 *
 * A run records that a scan was asked for and how it ended. Results stay in the listing history (places-history.ts).
 */

/** Longer than the slowest scan (about two minutes), so only a crashed run is ever taken for ended. */
const LEASE_MS = 5 * 60_000;
/** Ended runs are kept this long (pruneScanRuns). */
const KEEP_DAYS = 90;
const DAY_MS = 86_400_000;
const POINTS = GRID_SIZE ** 2;

const pg = () => env.mode() === "supabase";
/** The same phrase, whatever its capitals and spacing. In SQL: the generated column phrase_key. */
const phraseKey = (p: string) => p.trim().replace(/\s+/g, " ").toLowerCase();
const KEY_SQL = (n: number) => `lower(regexp_replace(btrim($${n}::text), '\\s+', ' ', 'g'))`;

/* ---------------- tracked phrases ---------------- */

type KeywordRow = { id: string; phrase: string; enabled: boolean; created_at: Date };
const toKeyword = (r: KeywordRow): TrackedKeyword => ({ id: r.id, phrase: r.phrase, enabled: r.enabled, createdAt: r.created_at.toISOString() });

export async function listTrackedKeywords(s: Scope): Promise<TrackedKeyword[]> {
  if (!pg()) return db.getLocal<TrackedKeyword[]>(s, "tracked_keywords", []);
  return (await read<KeywordRow>("select id, phrase, enabled, created_at from public.tracked_keywords where user_id = $1 and location_id = $2 order by created_at, id", [s.userId, s.loc])).map(toKeyword);
}

/** Adds a phrase, or returns the one already there. Storage only: limits and checks belong to keyword management (Phase 2). */
export async function addTrackedKeyword(s: Scope, phrase: string): Promise<TrackedKeyword> {
  if (pg()) {
    const made = await query<KeywordRow>(
      `insert into public.tracked_keywords (user_id, location_id, phrase) values ($1, $2, btrim($3))
       on conflict on constraint tracked_keywords_one_per_phrase do nothing returning id, phrase, enabled, created_at`, [s.userId, s.loc, phrase]);
    const row = made[0] ?? (await read<KeywordRow>(
      `select id, phrase, enabled, created_at from public.tracked_keywords where user_id = $1 and location_id = $2 and phrase_key = ${KEY_SQL(3)}`, [s.userId, s.loc, phrase]))[0];
    return toKeyword(row);
  }
  const fresh: TrackedKeyword = { id: randomUUID(), phrase: phrase.trim(), enabled: true, createdAt: new Date().toISOString() };
  const same = (k: TrackedKeyword) => phraseKey(k.phrase) === phraseKey(phrase);
  const list = await db.updateLocal<TrackedKeyword[]>(s, "tracked_keywords", [], (cur) => (cur.some(same) ? undefined : [...cur, fresh]));
  return list.find(same)!;
}

/* ---------------- scan runs ---------------- */

export type ClaimedRun = { id: string; token: string };
/** Saved scans and scans still running have used the user's daily grid points, so this one may not start. */
export class DailyPointsTaken extends Error {}

/**
 * Marks a scan as running, or returns null when this phrase is already being scanned for this location. Atomic across
 * server instances (a unique index). A run whose lease ended without a result is closed as interrupted first.
 *
 * In the same step it takes the scan's points from the user's daily allowance, all locations together, and throws
 * DailyPointsTaken when they do not fit. Used points are those of the last 24 hours' saved scans plus those of scans
 * running now; a run and its saved scan share an id, so a scan is never counted twice. Runs of one user start one at a
 * time (an advisory lock), so any number of simultaneous scans stays within the allowance. A failed scan saves nothing,
 * so its points are free again.
 */
export async function claimScanRun(s: Scope, run: { id: string; phrase: string; placeId: string; trigger: ScanRun["trigger"] }): Promise<ClaimedRun | null> {
  if (!pg()) return claimDemo(s, run);
  try {
    return await tx(async (c) => {
      const own = [s.userId, s.loc];
      await c.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`grid-points/${s.userId}`]);
      await c.query(
        `update public.visibility_scans set status = 'failed', failure_reason = 'interrupted', finished_at = now(), lease_until = null, lease_token = null
          where user_id = $1 and location_id = $2 and phrase_key = ${KEY_SQL(3)} and status = 'running' and lease_until <= now()`, [...own, run.phrase]);
      const made = await c.query<{ lease_token: string }>(
        `insert into public.visibility_scans (id, user_id, location_id, keyword_id, phrase, place_id, trigger, lease_until, lease_token)
         values ($4, $1, $2, (select id from public.tracked_keywords where user_id = $1 and location_id = $2 and phrase_key = ${KEY_SQL(3)}),
                 btrim($3::text), $5, $6, now() + make_interval(secs => $7), gen_random_uuid())
         on conflict (user_id, location_id, phrase_key) where status = 'running' do nothing
         returning lease_token`, [...own, run.phrase, run.id, run.placeId, run.trigger, LEASE_MS / 1000]);
      if (!made.rows[0]) return null;
      // Running scans first, then saved ones: a scan that finishes in between is seen in both, never in neither.
      const running = (await c.query<{ id: string; points_total: number }>(
        "select id, points_total from public.visibility_scans where user_id = $1 and status = 'running' and lease_until > now()", [s.userId])).rows;
      const saved = (await c.query<{ id: string; at: string; points: number }>(
        `select s->>'id' as id, s->>'at' as at, jsonb_array_length(s->'ranks') as points
           from public.location_records r, jsonb_array_elements(case when jsonb_typeof(r.value->'scans') = 'array' then r.value->'scans' else '[]'::jsonb end) s
          where r.user_id = $1 and r.key = 'places'`, [s.userId])).rows;
      // This run is among the running ones. Throwing undoes it.
      if (pointsTaken(running.map((r) => ({ id: r.id, points: r.points_total })), saved) > gridPointsPerDay()) throw new DailyPointsTaken();
      return { id: run.id, token: made.rows[0].lease_token };
    });
  } catch (e) {
    // The code can be deployed before the migration is applied: scans then work as before it, without this protection.
    if ((e as { code?: string }).code !== "42P01") throw e;
    console.warn("[scan] public.visibility_scans does not exist yet: apply 20261216000000_rank_tracking_foundations.sql. Scanning without overlap protection.");
    return { id: run.id, token: "" };
  }
}

/** Points of the last 24 hours' saved scans and of the running ones, each scan once. */
function pointsTaken(running: { id: string; points: number }[], saved: { id: string; at: string; points: number }[]): number {
  const recent = saved.filter((s) => Date.now() - Date.parse(s.at) < DAY_MS), ids = new Set(recent.map((s) => s.id));
  return [...recent, ...running.filter((r) => !ids.has(r.id))].reduce((n, x) => n + x.points, 0);
}

export type RunEnd = { status: "succeeded" | "incomplete"; measured: number } | { status: "failed"; reason: ScanFailure };

/** Records how a run ended, only while it is still this caller's run. Returns false when it is not. */
export async function finishScanRun(s: Scope, run: ClaimedRun, end: RunEnd): Promise<boolean> {
  if (!run.token) return false;
  const reason = end.status === "failed" ? end.reason : null, measured = end.status === "failed" ? null : end.measured;
  if (pg()) {
    const rows = await query(
      `update public.visibility_scans set status = $5, failure_reason = $6, points_measured = $7, finished_at = now(), lease_until = null, lease_token = null
        where user_id = $1 and location_id = $2 and id = $3 and lease_token = $4 and status = 'running' returning id`,
      [s.userId, s.loc, run.id, run.token, end.status, reason, measured]);
    return rows.length === 1;
  }
  let done = false;
  await db.updateLocal<DemoRun[]>(s, "visibility_scans", [], (runs) => runs.map((r) => {
    if (r.id !== run.id || r.leaseToken !== run.token || r.status !== "running") return r;
    done = true;
    return { ...ended(r), status: end.status, ...(reason ? { failureReason: reason } : {}), ...(measured !== null ? { measured } : {}) };
  }));
  return done;
}

/** A location's scan runs, newest first. */
export async function listScanRuns(s: Scope, limit = 50): Promise<ScanRun[]> {
  if (!pg()) return (await db.getLocal<DemoRun[]>(s, "visibility_scans", [])).slice(0, limit).map(({ leaseToken: _t, leaseUntil: _u, ...r }) => r);
  const rows = await read<{ id: string; keyword_id: string | null; phrase: string; place_id: string; trigger: ScanRun["trigger"]; status: ScanRun["status"]; failure_reason: ScanFailure | null; points_total: number; points_measured: number | null; started_at: Date; finished_at: Date | null }>(
    `select id, keyword_id, phrase, place_id, trigger, status, failure_reason, points_total, points_measured, started_at, finished_at
       from public.visibility_scans where user_id = $1 and location_id = $2 order by started_at desc limit $3`, [s.userId, s.loc, limit]);
  return rows.map((r) => ({
    id: r.id, phrase: r.phrase, placeId: r.place_id, trigger: r.trigger, status: r.status, total: r.points_total, startedAt: r.started_at.toISOString(),
    ...(r.keyword_id ? { keywordId: r.keyword_id } : {}), ...(r.failure_reason ? { failureReason: r.failure_reason } : {}),
    ...(r.points_measured !== null ? { measured: r.points_measured } : {}), ...(r.finished_at ? { finishedAt: r.finished_at.toISOString() } : {}),
  }));
}

/**
 * Closes runs whose server stopped in the middle (their lease is over), then deletes ended runs older than 90 days, for
 * every user. A run that is still running is never deleted, whatever its age. Part of the daily clean-up.
 */
export async function pruneScanRuns(userIds: string[], now = new Date()): Promise<number> {
  if (pg()) {
    try {
      await query(
        `update public.visibility_scans set status = 'failed', failure_reason = 'interrupted', finished_at = lease_until, lease_until = null, lease_token = null
          where status = 'running' and lease_until <= $1`, [now]);
      return (await query("delete from public.visibility_scans where status <> 'running' and finished_at < $1::timestamptz - make_interval(days => $2) returning id", [now, KEEP_DAYS])).length;
    } catch (e) {
      if ((e as { code?: string }).code !== "42P01") throw e;
      return 0; // The migration has not been applied: there is nothing to clean.
    }
  }
  let n = 0;
  for (const userId of userIds) {
    for (const loc of (await db.getLocations(userId)).ids) {
      await db.updateLocal<DemoRun[]>({ userId, loc }, "visibility_scans", [], (runs) => {
        const closed = runs.map((r): DemoRun => (r.status === "running" && Date.parse(r.leaseUntil!) <= now.getTime() ? { ...ended(r), finishedAt: r.leaseUntil, status: "failed", failureReason: "interrupted" } : r));
        const kept = closed.filter((r) => r.status === "running" || now.getTime() - Date.parse(r.finishedAt!) < KEEP_DAYS * DAY_MS);
        n += runs.length - kept.length;
        return kept.length === runs.length && kept.every((r, i) => r === runs[i]) ? undefined : kept;
      });
    }
  }
  return n;
}

type DemoRun = ScanRun & { leaseToken?: string; leaseUntil?: string };
const ended = ({ leaseToken: _t, leaseUntil: _u, ...r }: DemoRun): DemoRun => ({ ...r, finishedAt: new Date().toISOString() });

/** One claim at a time per user in this process, which is all the JSON store supports. */
const demo = globalThis as unknown as { __gmbScanClaims?: Map<string, Promise<unknown>> };
async function claimDemo(s: Scope, run: Parameters<typeof claimDemoNow>[1]): Promise<ClaimedRun | null> {
  const queue = (demo.__gmbScanClaims ??= new Map());
  const mine = (queue.get(s.userId) ?? Promise.resolve()).catch(() => undefined).then(() => claimDemoNow(s, run));
  queue.set(s.userId, mine);
  try {
    return await mine;
  } finally {
    if (queue.get(s.userId) === mine) queue.delete(s.userId);
  }
}

async function claimDemoNow(s: Scope, run: { id: string; phrase: string; placeId: string; trigger: ScanRun["trigger"] }): Promise<ClaimedRun | null> {
  const key = phraseKey(run.phrase), token = randomUUID(), now = Date.now();
  const running: { id: string; points: number }[] = [], saved: { id: string; at: string; points: number }[] = [];
  const { ids } = await db.getLocations(s.userId);
  for (const loc of ids) for (const r of await db.getLocal<DemoRun[]>({ ...s, loc }, "visibility_scans", [])) if (r.status === "running" && Date.parse(r.leaseUntil!) > now) running.push({ id: r.id, points: r.total });
  for (const loc of ids) for (const x of (await db.getPlaces({ ...s, loc })).scans) saved.push({ id: x.id, at: x.at, points: x.ranks.length });
  const full = pointsTaken(running, saved) + POINTS > gridPointsPerDay();
  const keywordId = (await listTrackedKeywords(s)).find((k) => phraseKey(k.phrase) === key)?.id;
  let ok = false;
  await db.updateLocal<DemoRun[]>(s, "visibility_scans", [], (runs) => {
    const cur = runs.map((r): DemoRun => (r.status === "running" && phraseKey(r.phrase) === key && Date.parse(r.leaseUntil!) <= now ? { ...ended(r), status: "failed", failureReason: "interrupted" } : r));
    if (cur.some((r) => r.status === "running" && phraseKey(r.phrase) === key)) return undefined;
    if (full) throw new DailyPointsTaken();
    ok = true;
    return [{ id: run.id, ...(keywordId ? { keywordId } : {}), phrase: run.phrase.trim(), placeId: run.placeId, trigger: run.trigger, status: "running", total: POINTS,
      startedAt: new Date(now).toISOString(), leaseToken: token, leaseUntil: new Date(now + LEASE_MS).toISOString() }, ...cur];
  });
  return ok ? { id: run.id, token } : null;
}

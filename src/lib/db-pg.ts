import "server-only";
import { Pool, type PoolClient } from "pg";
import { connectionString, sslFor } from "./db-ssl";

/**
 * PostgreSQL (Supabase) storage for APP_MODE=supabase. Server only: it connects with DATABASE_URL, a privileged
 * connection that bypasses Row Level Security, so every query here names the user it acts for.
 *
 * The rest of the app keeps using the store's key names. This module maps them onto tables (see
 * supabase/migrations/*_gmbmirror_core.sql):
 *   "locations"                         -> accounts + locations
 *   "ai_usage"                          -> user_records
 *   "google" / "loc:<id>:google"        -> google_connections
 *   "<key>" / "loc:<id>:<key>"          -> location_records ("main" location for the key without a prefix)
 * Jobs and rate limits have their own tables and functions (jobs-pg.ts, ratelimit-pg.ts).
 */

const g = globalThis as unknown as { __gmbPgPool?: Pool };

/** One small pool per server instance. On Vercel each function instance keeps a few connections to the pooler. */
export function pool(): Pool {
  if (g.__gmbPgPool) return g.__gmbPgPool;
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error("DATABASE_URL is not set (APP_MODE=supabase stores data in PostgreSQL).");
  // TLS comes from sslFor, not from the URL, so certificates are always verified (Supabase's CA is built in).
  const { url, host } = connectionString(raw);
  g.__gmbPgPool = new Pool({
    connectionString: url,
    ssl: sslFor(host),
    max: Math.max(1, Number(process.env.DATABASE_POOL_MAX) || 3),
    // Production runs next to the database, so opening a connection is quick. A development machine can be far away
    // (seconds per connection, and each one can fail on a poor route), so it keeps idle ones for longer.
    idleTimeoutMillis: process.env.NODE_ENV === "production" ? 10_000 : 60_000,
    connectionTimeoutMillis: 10_000,
    keepAlive: true,
  });
  // An idle connection the other side closed: the pool has already dropped it and opens a new one when needed.
  // Without this listener Node treats it as an uncaught error.
  g.__gmbPgPool.on("error", (e) => console.warn(`[db] idle connection lost (${why(e)})`));
  return g.__gmbPgPool;
}

/** Closes the pool (tests and scripts; a restart starts a new one). */
export async function closePool() {
  const p = g.__gmbPgPool;
  g.__gmbPgPool = undefined;
  if (p) await p.end();
}

/** Queries slower than this are logged (statement start only, never the values). DB_SLOW_MS overrides. */
const SLOW_MS = Number(process.env.DB_SLOW_MS) > 0 ? Number(process.env.DB_SLOW_MS) : 250;
const slowLog = (sql: string, ms: number) => {
  if (ms >= SLOW_MS) console.warn(`[db] slow ${Math.round(ms)}ms: ${sql.replace(/\s+/g, " ").trim().slice(0, 90)}`);
};

const why = (e: unknown) => (e as { code?: string } | null)?.code ?? (e instanceof Error ? e.message : "error");

/** The connection itself failed (not the statement): closed, reset or unreachable, or the database is restarting. */
function connectionLost(e: unknown): boolean {
  const code = (e as { code?: string } | null)?.code ?? "";
  if (/^(ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|08\w{3}|57P0[123])$/.test(code)) return true;
  return e instanceof Error && /^Connection terminated|connection error and is not queryable/.test(e.message);
}

const TRIES = 3;
/** No new try starts later than this, so a page waits for a bounded time and then reports the error. */
const RETRY_WITHIN_MS = 12_000;

/**
 * Runs `step` again when the connection was lost. Only for steps that are safe to repeat: opening a connection (no
 * statement was sent) and reads. Never for a write: its answer can be lost after the database has saved it.
 */
async function again<T>(step: () => Promise<T>): Promise<T> {
  const t0 = performance.now();
  for (let n = 1; ; n++) {
    try {
      return await step();
    } catch (e) {
      if (n >= TRIES || !connectionLost(e) || performance.now() - t0 > RETRY_WITHIN_MS) throw e;
      console.warn(`[db] connection lost (${why(e)}), try ${n + 1} of ${TRIES}`);
      await new Promise((r) => setTimeout(r, 150 * n));
    }
  }
}

// A connection in use can also break between statements. The statement that follows reports it; this listener only
// keeps Node from treating it as an uncaught error.
const heard = () => undefined;

/** Borrows a connection for `use` and always gives it back. One that failed is closed instead of being reused. */
async function borrow<T>(use: (c: PoolClient) => Promise<T>, open: () => Promise<PoolClient> = () => pool().connect()): Promise<T> {
  const c = await open();
  c.on("error", heard);
  let failed: unknown;
  try {
    return await use(c);
  } catch (e) {
    failed = e;
    throw e;
  } finally {
    c.release(connectionLost(failed));
    c.off("error", heard);
  }
}

const connect = () => again(() => pool().connect());

/** One statement. Opening the connection is retried; the statement is not, because it may be a write. */
export async function query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  const t0 = performance.now();
  try {
    return await borrow(async (c) => (await c.query(sql, params)).rows as T[], connect);
  } finally {
    slowLog(sql, performance.now() - t0);
  }
}

/** One statement that changes nothing (a plain select, no function that writes). Asked again if the connection is lost. */
export async function read<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  const t0 = performance.now();
  try {
    return await again(() => borrow(async (c) => (await c.query(sql, params)).rows as T[]));
  } finally {
    slowLog(sql, performance.now() - t0);
  }
}

/** Runs `fn` in one transaction (committed, or rolled back on any error). Slow transactions are logged. */
export async function tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const t0 = performance.now();
  // "begin" is part of opening: a connection that turns out to be dead there is replaced, and `fn` has not run yet.
  // From `fn` on nothing is repeated.
  const open = () => again(async () => {
    const c = await pool().connect();
    c.on("error", heard);
    try {
      await c.query("begin");
      return c;
    } catch (e) {
      c.release(true);
      throw e;
    } finally {
      c.off("error", heard);
    }
  });
  try {
    return await borrow(async (c) => {
      const waited = performance.now() - t0;
      if (waited >= SLOW_MS) console.warn(`[db] waited ${Math.round(waited)}ms for a connection (pool size ${process.env.DATABASE_POOL_MAX || 3})`);
      try {
        const out = await fn(c);
        await c.query("commit");
        return out;
      } catch (e) {
        await c.query("rollback").catch(() => undefined);
        throw e;
      }
    }, open);
  } finally {
    slowLog("transaction", performance.now() - t0);
  }
}

/** Serialises read-change-write steps on one record across every server instance, until the transaction ends. */
const lock = (c: PoolClient, userId: string, what: string) => c.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`${userId}/${what}`]);

/** Per-user records shared by every location (supabase/migrations: user_records). */
export const USER_KEYS = ["ai_usage", "notifications", "email_log"];

export const PG_LOCATION_KEYS = ["business", "checks", "replies", "posts", "guide", "places", "growth", "automation_log", "reports", "share_events", "review_stats", "insights_notes", "gbp_scores", "citations"];

type Route = { t: "index" } | { t: "user"; key: string } | { t: "google"; loc: string } | { t: "loc"; loc: string; key: string };

export function route(key: string): Route {
  if (key === "locations") return { t: "index" };
  if (USER_KEYS.includes(key)) return { t: "user", key };
  const m = key.match(/^loc:([A-Za-z0-9_-]{1,40}):(.+)$/);
  const loc = m ? m[1] : "main", k = m ? m[2] : key;
  if (k === "google") return { t: "google", loc };
  if (PG_LOCATION_KEYS.includes(k)) return { t: "loc", loc, key: k };
  throw new Error(`Unknown storage key "${key}".`);
}

type Index = { active: string; ids: string[]; mainRemoved?: boolean };

/** Runs a select: on a transaction's own connection, or through `read` outside one. */
type Ask = (sql: string, params: unknown[]) => Promise<Record<string, unknown>[]>;
const inside = (c: PoolClient): Ask => async (sql, params) => (await c.query(sql, params)).rows;

async function readIndex(ask: Ask, userId: string): Promise<Index | null> {
  // One round trip: the account row and its locations in order.
  const acc = (await ask(
    `select a.active_location, a.main_removed,
            coalesce((select array_agg(l.id order by l.position, l.created_at) from public.locations l where l.user_id = a.user_id), '{}') as ids
       from public.accounts a where a.user_id = $1`,
    [userId],
  ))[0];
  if (!acc) return null;
  return { active: acc.active_location as string, ids: acc.ids as string[], ...(acc.main_removed ? { mainRemoved: true } : {}) };
}

/** Saves the location list: ids no longer listed are deleted with everything they hold (removing a location). */
async function writeIndex(c: PoolClient, userId: string, idx: Index) {
  await c.query(
    `insert into public.accounts (user_id, active_location, main_removed) values ($1, $2, $3)
     on conflict (user_id) do update set active_location = excluded.active_location, main_removed = excluded.main_removed, updated_at = now()`,
    [userId, idx.active, Boolean(idx.mainRemoved)],
  );
  for (const [i, id] of idx.ids.entries()) {
    await c.query("insert into public.locations (user_id, id, position) values ($1, $2, $3) on conflict (user_id, id) do update set position = excluded.position", [userId, id, i]);
  }
  await c.query("delete from public.locations where user_id = $1 and not (id = any($2::text[]))", [userId, idx.ids]);
}

/**
 * A location must exist before data is written to it. "main" is created on first use unless it was removed; any
 * other location exists only after it was added to the list, so a late write can never bring back a removed one.
 */
async function ensureLocation(c: PoolClient, userId: string, loc: string) {
  const has = await c.query("select 1 from public.locations where user_id = $1 and id = $2", [userId, loc]);
  if (has.rowCount) return;
  if (loc !== "main") throw new Error("This location no longer exists.");
  const acc = (await c.query("select main_removed from public.accounts where user_id = $1", [userId])).rows[0];
  if (acc?.main_removed) throw new Error("This location no longer exists.");
  await c.query("insert into public.accounts (user_id) values ($1) on conflict (user_id) do nothing", [userId]);
  await c.query("insert into public.locations (user_id, id, position) values ($1, 'main', 0) on conflict do nothing", [userId]);
}

async function readValue(ask: Ask, userId: string, r: Exclude<Route, { t: "index" }>, forUpdate = false): Promise<unknown> {
  const fu = forUpdate ? " for update" : "";
  if (r.t === "user") return (await ask(`select value from public.user_records where user_id = $1 and key = $2${fu}`, [userId, r.key]))[0]?.value;
  if (r.t === "google") return (await ask(`select connection as value from public.google_connections where user_id = $1 and location_id = $2${fu}`, [userId, r.loc]))[0]?.value;
  return (await ask(`select value from public.location_records where user_id = $1 and location_id = $2 and key = $3${fu}`, [userId, r.loc, r.key]))[0]?.value;
}

async function writeValue(c: PoolClient, userId: string, r: Exclude<Route, { t: "index" }>, value: unknown) {
  const v = JSON.stringify(value);
  if (r.t === "user") {
    await c.query("insert into public.accounts (user_id) values ($1) on conflict (user_id) do nothing", [userId]);
    await c.query(
      `insert into public.user_records (user_id, key, value) values ($1, $2, $3::jsonb)
       on conflict (user_id, key) do update set value = excluded.value, version = public.user_records.version + 1, updated_at = now()`,
      [userId, r.key, v],
    );
    return;
  }
  await ensureLocation(c, userId, r.loc);
  if (r.t === "google") {
    await c.query(
      `insert into public.google_connections (user_id, location_id, connection) values ($1, $2, $3::jsonb)
       on conflict (user_id, location_id) do update set connection = excluded.connection, version = public.google_connections.version + 1, updated_at = now()`,
      [userId, r.loc, v],
    );
    return;
  }
  await c.query(
    `insert into public.location_records (user_id, location_id, key, value) values ($1, $2, $3, $4::jsonb)
     on conflict (user_id, location_id, key) do update set value = excluded.value, version = public.location_records.version + 1, updated_at = now()`,
    [userId, r.loc, r.key, v],
  );
}

export async function pgGet<T>(userId: string, key: string, fallback: T): Promise<T> {
  const r = route(key);
  if (r.t === "index") return ((await readIndex(read, userId)) as T) ?? fallback;
  const v = await readValue(read, userId, r);
  return v === undefined || v === null ? fallback : (v as T);
}

/**
 * Several stored values of one user in one round trip (location records of any locations, and Google connections).
 * Returns the stored value for each key found; keys not found are absent. The location index is not included.
 */
export async function pgGetMany(userId: string, keys: string[]): Promise<Record<string, unknown>> {
  const locs: string[] = [], locKeys: string[] = [], googleLocs: string[] = [], userKeys: string[] = [];
  const back = new Map<string, string>();
  for (const key of keys) {
    const r = route(key);
    if (r.t === "loc") { locs.push(r.loc); locKeys.push(r.key); back.set(`L|${r.loc}|${r.key}`, key); }
    else if (r.t === "google") { googleLocs.push(r.loc); back.set(`G|${r.loc}`, key); }
    else if (r.t === "user") { userKeys.push(r.key); back.set(`U|${r.key}`, key); }
  }
  const rows = await read<{ t: string; loc: string; key: string; value: unknown }>(
    `select 'L' as t, location_id as loc, key, value from public.location_records
       where user_id = $1 and (location_id, key) in (select * from unnest($2::text[], $3::text[]))
     union all
     select 'G', location_id, 'google', connection from public.google_connections where user_id = $1 and location_id = any($4::text[])
     union all
     select 'U', '', key, value from public.user_records where user_id = $1 and key = any($5::text[])`,
    [userId, locs, locKeys, googleLocs, userKeys],
  );
  const out: Record<string, unknown> = {};
  for (const r of rows) {
    const k = back.get(r.t === "L" ? `L|${r.loc}|${r.key}` : r.t === "G" ? `G|${r.loc}` : `U|${r.key}`);
    if (k) out[k] = r.value;
  }
  return out;
}

export async function pgSet(userId: string, key: string, value: unknown): Promise<void> {
  const r = route(key);
  await tx(async (c) => {
    await lock(c, userId, key);
    if (r.t === "index") await writeIndex(c, userId, value as Index);
    else await writeValue(c, userId, r, value);
  });
}

/** Read, change and write as one step, safe across server instances (an advisory lock per user and key). */
export async function pgUpdate<T>(userId: string, key: string, fallback: T, fn: (cur: T) => T | undefined): Promise<T> {
  const r = route(key);
  return tx(async (c) => {
    await lock(c, userId, key);
    if (r.t === "index") {
      const cur = ((await readIndex(inside(c), userId)) as T) ?? fallback;
      const next = fn(cur);
      if (next === undefined) return cur;
      await writeIndex(c, userId, next as Index);
      return next;
    }
    const raw = await readValue(inside(c), userId, r, true);
    const cur = raw === undefined || raw === null ? fallback : (raw as T);
    const next = fn(cur);
    if (next === undefined) return cur;
    await writeValue(c, userId, r, next);
    return next;
  });
}

export async function pgDelete(userId: string, key: string): Promise<void> {
  const r = route(key);
  if (r.t === "index") {
    await query("delete from public.accounts where user_id = $1", [userId]);
    return;
  }
  if (r.t === "user") await query("delete from public.user_records where user_id = $1 and key = $2", [userId, r.key]);
  else if (r.t === "google") await query("delete from public.google_connections where user_id = $1 and location_id = $2", [userId, r.loc]);
  else await query("delete from public.location_records where user_id = $1 and location_id = $2 and key = $3", [userId, r.loc, r.key]);
}

/** Everything the user has: the account row and, through foreign keys, every location, record, connection and job. */
export async function pgDeleteAccount(userId: string): Promise<void> {
  await query("delete from public.accounts where user_id = $1", [userId]);
}

/** Every location's business name for one user, in one query (the app's location menu). */
/** Every location's switcher summary in one query: selected fields only, so no token ever leaves the database here. */
export async function pgLocationSummaries(userId: string): Promise<SummaryRow[]> {
  return read<SummaryRow>(
    `select l.id as location_id, b.value->>'name' as name, b.value->>'location' as city,
            g.connection->>'locationTitle' as g_title, g.connection->>'locationAddress' as g_address,
            coalesce(g.connection->>'accountTitle', g.connection->>'accountLabel') as account, g.connection->>'accountType' as account_type,
            g.connection->>'locationName' as location_name, coalesce((g.connection->>'needsReconnect')::boolean, false) as needs_reconnect,
            g.connection#>>'{access,state}' as access_state, (g.connection is not null) as has_google
       from public.locations l
       left join public.location_records b on b.user_id = l.user_id and b.location_id = l.id and b.key = 'business'
       left join public.google_connections g on g.user_id = l.user_id and g.location_id = l.id
      where l.user_id = $1`, [userId]);
}

export type SummaryRow = {
  location_id: string; name: string | null; city: string | null; g_title: string | null; g_address: string | null; account: string | null; account_type: string | null;
  location_name: string | null; needs_reconnect: boolean; access_state: string | null; has_google: boolean;
};

export async function pgListUserIds(): Promise<string[]> {
  return (await read<{ user_id: string }>("select user_id from public.accounts order by created_at")).map((r) => r.user_id);
}

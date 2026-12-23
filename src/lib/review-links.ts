import "server-only";
import { randomInt } from "node:crypto";
import { env } from "./env";
import { query, read } from "./db-pg";
import { CODE, COUNT_DAYS, KEEP_DAYS, reviewLink } from "./review-requests";
import { db, type Scope } from "./store";

/**
 * Tracked review links: a random code, the business it belongs to, and when it was made, opened in WhatsApp and first
 * clicked. Nothing about the customer is known here; only the receptionist's browser knows who got which code.
 * Supabase mode: the table of 20261217094300_review_requests.sql. Demo mode: the per-location key "review_requests".
 * The database connection bypasses Row Level Security, so every statement names the user and the location, except the
 * public click, which knows only the code.
 */
type DemoRow = { code: string; createdAt: string; openedAt?: string; clickedAt?: string };
export type LinkCounts = { requests: number; clicks: number };

const DAY_MS = 86_400_000;
const pg = () => env.mode() === "supabase";
const LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
const newCode = () => Array.from({ length: 12 }, () => LETTERS[randomInt(LETTERS.length)]).join("");

/** The code can be live before the migration is applied: requests then use the direct Google link, without tracking. */
async function ifReady<T>(fn: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if ((e as { code?: string }).code !== "42P01") throw e;
    console.warn("[review-links] public.review_requests does not exist yet: apply 20261217094300_review_requests.sql.");
    return fallback;
  }
}

const rowsOf = (s: Scope) => db.getLocal<DemoRow[]>(s, "review_requests", []);
const fresh = (iso: string, days: number, now = Date.now()) => now - Date.parse(iso) < days * DAY_MS;

/** A new code for the next request, or null when tracking is not available. */
export async function createLink(s: Scope): Promise<string | null> {
  const code = newCode();
  if (pg()) return ifReady(async () => {
    await query("insert into public.review_requests (code, user_id, location_id) values ($1, $2, $3)", [code, s.userId, s.loc]);
    return code;
  }, null);
  await db.updateLocal<DemoRow[]>(s, "review_requests", [], (rows) => [{ code, createdAt: new Date().toISOString() }, ...rows]);
  return code;
}

/** Marks this location's codes as opened in WhatsApp. Returns how many were not marked before, and which were clicked. */
export async function markOpened(s: Scope, codes: string[]): Promise<{ opened: number; clicked: string[] }> {
  if (!codes.length) return { opened: 0, clicked: [] };
  if (pg()) return ifReady(async () => {
    const opened = await query("update public.review_requests set opened_at = now() where user_id = $1 and location_id = $2 and code = any($3::text[]) and opened_at is null returning code", [s.userId, s.loc, codes]);
    const clicked = await read<{ code: string }>("select code from public.review_requests where user_id = $1 and location_id = $2 and code = any($3::text[]) and clicked_at is not null", [s.userId, s.loc, codes]);
    return { opened: opened.length, clicked: clicked.map((r) => r.code) };
  }, { opened: 0, clicked: [] });
  let opened = 0;
  const rows = await db.updateLocal<DemoRow[]>(s, "review_requests", [], (cur) => {
    const next = cur.map((r) => (codes.includes(r.code) && !r.openedAt ? (opened++, { ...r, openedAt: new Date().toISOString() }) : r));
    return opened ? next : undefined;
  });
  return { opened, clicked: rows.filter((r) => r.clickedAt && codes.includes(r.code)).map((r) => r.code) };
}

/** The last COUNT_DAYS days. A clicked link counts as a request even if the browser never reported it. Null: no tracking. */
export async function linkCounts(s: Scope): Promise<LinkCounts | null> {
  if (pg()) return ifReady(async () => (await read<LinkCounts>(
    `select count(*) filter (where opened_at is not null or clicked_at is not null)::integer as requests, count(clicked_at)::integer as clicks
       from public.review_requests where user_id = $1 and location_id = $2 and created_at > now() - make_interval(days => $3)`, [s.userId, s.loc, COUNT_DAYS]))[0], null);
  const rows = (await rowsOf(s)).filter((r) => fresh(r.createdAt, COUNT_DAYS));
  return { requests: rows.filter((r) => r.openedAt || r.clickedAt).length, clicks: rows.filter((r) => r.clickedAt).length };
}

/**
 * The Google review page a code leads to, or null when the code is unknown, over 90 days old, or the business has no
 * listing any more. `count`: record the first time it was opened (false for link previews).
 */
export async function followLink(code: string, count: boolean): Promise<string | null> {
  if (!CODE.test(code)) return null;
  const s = pg() ? await ifReady(() => findPg(code, count), null) : await findDemo(code, count);
  if (!s) return null;
  const [b, google] = await Promise.all([db.getBusiness(s), db.getGoogle(s)]);
  return b ? reviewLink(b, google) : null;
}

async function findPg(code: string, count: boolean): Promise<Scope | null> {
  const r = (await read<{ user_id: string; location_id: string; clicked: boolean }>(
    `select user_id, location_id, clicked_at is not null as clicked from public.review_requests where code = $1 and created_at > now() - make_interval(days => $2)`, [code, KEEP_DAYS]))[0];
  if (!r) return null;
  if (count && !r.clicked) await query("update public.review_requests set clicked_at = now() where code = $1 and clicked_at is null", [code]);
  return { userId: r.user_id, loc: r.location_id };
}

async function findDemo(code: string, count: boolean): Promise<Scope | null> {
  for (const userId of await db.listUserIds()) {
    for (const loc of (await db.getLocations(userId)).ids) {
      const s = { userId, loc };
      if (!(await rowsOf(s)).some((r) => r.code === code && fresh(r.createdAt, KEEP_DAYS))) continue;
      if (count) await db.updateLocal<DemoRow[]>(s, "review_requests", [], (cur) => cur.map((r) => (r.code === code && !r.clickedAt ? { ...r, clickedAt: new Date().toISOString() } : r)));
      return s;
    }
  }
  return null;
}

/** Deletes tracked links older than 90 days, for every user. Part of the daily clean-up. */
export async function pruneLinks(userIds: string[], now = new Date()): Promise<number> {
  if (pg()) return ifReady(async () => (await query("delete from public.review_requests where created_at <= $1::timestamptz - make_interval(days => $2) returning code", [now, KEEP_DAYS])).length, 0);
  let n = 0;
  for (const userId of userIds) for (const loc of (await db.getLocations(userId)).ids) {
    await db.updateLocal<DemoRow[]>({ userId, loc }, "review_requests", [], (rows) => {
      const kept = rows.filter((r) => fresh(r.createdAt, KEEP_DAYS, now.getTime()));
      n += rows.length - kept.length;
      return kept.length === rows.length ? undefined : kept;
    });
  }
  return n;
}

import "server-only";
import { isIP } from "node:net";
import { headers } from "next/headers";

/**
 * Fixed-window rate limiter held in this server process's memory.
 * It needs no extra service, but the counts are per process: with several instances or serverless
 * functions each one keeps its own count, and a restart clears them. Use a shared store for that setup.
 */
type Bucket = { count: number; resetAt: number };
// One map per process, even when Next.js loads this module once per bundle (route handlers and pages).
const g = globalThis as unknown as { __gmbRateBuckets?: Map<string, Bucket> };
const buckets = (g.__gmbRateBuckets ??= new Map<string, Bucket>());
const MAX_BUCKETS = 10_000;

export type Limit = { limit: number; windowMs: number };

export const LIMITS = {
  /** Every login attempt from one client address, whatever the account. */
  loginPerIp: { limit: 20, windowMs: 15 * 60_000 },
  /**
   * Failed logins for one account from one client: an address, or a browser that has logged in to the account
   * before. Blocks guessing from one place without letting it lock the owner out elsewhere. Cleared by a success.
   */
  loginFailPerClient: { limit: 5, windowMs: 15 * 60_000 },
  /** Failed logins for one account from anywhere. Catches guessing spread over many addresses; recognised browsers are exempt. */
  loginFailPerAccount: { limit: 20, windowMs: 60 * 60_000 },
  /**
   * Sign-up attempts per client address. Many genuine people can share one address (mobile networks behind carrier
   * NAT, offices, colleges), so this only stops bulk account creation; the per-email limit below stops one inbox
   * being sent link after link. Supabase Auth applies its own email limits on top.
   */
  signupPerIp: { limit: 20, windowMs: 60 * 60_000 },
  signupPerEmail: { limit: 3, windowMs: 60 * 60_000 },
  /** Password reset emails: per client address, and per email address. */
  resetPerIp: { limit: 5, windowMs: 60 * 60_000 },
  resetPerEmail: { limit: 3, windowMs: 60 * 60_000 },
  /** "Send the confirmation link again": per client address, and per email address. */
  confirmPerIp: { limit: 5, windowMs: 60 * 60_000 },
  confirmPerEmail: { limit: 3, windowMs: 60 * 60_000 },
  /** Emails sent for one account (notifications, reports), and support messages from visitors in total. */
  emailPerUser: { limit: 20, windowMs: 60 * 60_000 },
  emailSupport: { limit: 40, windowMs: 60 * 60_000 },
  /** The contact form, per client address. */
  contactPerIp: { limit: 3, windowMs: 60 * 60_000 },
  /** "Email me this report", per user. */
  reportEmailPerUser: { limit: 5, windowMs: 60 * 60_000 },
  /** Each visibility check makes several paid model calls. */
  visibilityPerUser: { limit: 6, windowMs: 60 * 60_000 },
  /** Reply and post drafts, one model call each. */
  draftPerUser: { limit: 30, windowMs: 60 * 60_000 },
  /** Claude-written dashboard recommendations, per user. Only made when the underlying data changed. */
  growthPerUser: { limit: 12, windowMs: 60 * 60_000 },
  /**
   * Every Business Profile API request from this process. Google's approved project quota is 300 a minute; the guard
   * stays below it. GBP_QPM_GUARD overrides it (the test servers raise it: their Google stand-in has no quota).
   */
  gbpProject: { limit: Number(process.env.GBP_QPM_GUARD) > 0 ? Number(process.env.GBP_QPM_GUARD) : 250, windowMs: 60_000 },
  /** Replies and posts sent to one location. Google allows 10 profile edits a minute per profile. */
  // GBP_EDITS_PER_MIN exists for the test servers, where every test account shares one stand-in location.
  gbpEditsPerLocation: { limit: Number(process.env.GBP_EDITS_PER_MIN) > 0 ? Number(process.env.GBP_EDITS_PER_MIN) : 10, windowMs: 60_000 },
  /** Manual "update insights" and "check Google again" requests, per user. */
  gbpRefreshPerUser: { limit: 20, windowMs: 60 * 60_000 },
  /** "Refresh businesses": one Google listing of accounts and locations per sign-in, per press. */
  gbpDirectoryPerUser: { limit: 10, windowMs: 10 * 60_000 },
} satisfies Record<string, Limit>;

const HOUR_MS = 60 * 60_000;
/** A whole number of 1 or more from the server settings; anything else (unset, 0, text) gives the default. */
export function positiveSetting(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
}
/**
 * Google Places requests per user and hour: business finder, profile audit, and finding the
 * middle of a grid. Grid searches and competitor names have their own limits, so none of the three can block another.
 */
export const placesLimit = (): Limit => ({ limit: positiveSetting("PLACES_REQUESTS_PER_HOUR", 500), windowMs: HOUR_MS });
/**
 * Google Places requests a minute for all users together, for each Google method (Google counts each method apart).
 * PLACES_QPM_GUARD, default 300, at least the 25 searches of one scan. Keep it at or below half of the quota shown in
 * Google Cloud: counts restart every minute, so a burst at the turn of a minute can reach twice this number.
 */
export const placesMinuteLimit = (): Limit => ({ limit: Math.max(25, positiveSetting("PLACES_QPM_GUARD", 300)), windowMs: 60_000 });
/** Competitor names read from Google per user and hour. Names still in the short cache are not counted. */
export const competitorNamesLimit = (): Limit => ({ limit: positiveSetting("COMPETITOR_NAMES_PER_HOUR", 100), windowMs: HOUR_MS });

/**
 * Keyword research: Google searches per user and day, one for each keyword checked or opened. These ask for ratings and
 * review counts, so Google charges for each one.
 */
export const keywordLimit = (): Limit => ({ limit: positiveSetting("KEYWORD_SEARCHES_PER_DAY", 40), windowMs: 24 * HOUR_MS });

/**
 * Citation Audit: directories searched, one paid Claude web search each (about $0.04). Per user and day, per user and
 * week, and for all users together a day, so many new accounts cannot run up the bill either.
 */
export const citationLimits = (userId: string): { key: string; limit: Limit; what: string }[] => [
  { key: `citations:day:${userId}`, limit: { limit: positiveSetting("CITATION_CHECKS_PER_DAY", 12), windowMs: 24 * HOUR_MS }, what: "a day" },
  { key: `citations:week:${userId}`, limit: { limit: positiveSetting("CITATION_CHECKS_PER_WEEK", 25), windowMs: 7 * 24 * HOUR_MS }, what: "a week" },
  { key: "citations:everyone", limit: { limit: positiveSetting("CITATION_CHECKS_PER_DAY_TOTAL", 200), windowMs: 24 * HOUR_MS }, what: "" },
];

function prune(now: number) {
  for (const [k, b] of buckets) if (b.resetAt <= now) buckets.delete(k);
  // Still full of live buckets: drop the oldest so memory stays bounded.
  for (const k of buckets.keys()) {
    if (buckets.size < MAX_BUCKETS) break;
    buckets.delete(k);
  }
}

/**
 * Grid searches per user and hour. They ask for place IDs only, which Google does not charge for, and the daily
 * allowance is the real cap; this one stops repeated failing scans, which the daily count (saved scans) does not see.
 * It always leaves room for the whole daily allowance plus one failed scan, so a scan the page offers is never refused.
 */
export const gridLimit = (pointsPerDay: number, pointsPerScan: number): Limit => ({ limit: pointsPerDay + pointsPerScan, windowMs: 60 * 60_000 });

/** Counts one attempt. Returns ok=false once the limit for the window is used up. */
export function take(key: string, { limit, windowMs }: Limit, cost = 1): { ok: boolean; retryAfterSec: number } {
  const now = Date.now();
  if (buckets.size >= MAX_BUCKETS) prune(now);
  const b = buckets.get(key);
  if (!b || b.resetAt <= now) {
    if (cost > limit) return { ok: false, retryAfterSec: Math.ceil(windowMs / 1000) };
    buckets.set(key, { count: cost, resetAt: now + windowMs });
    return { ok: true, retryAfterSec: 0 };
  }
  if (b.count + cost > limit) return { ok: false, retryAfterSec: Math.ceil((b.resetAt - now) / 1000) };
  b.count += cost;
  return { ok: true, retryAfterSec: 0 };
}

/** Whether a limit is already used up, without counting an attempt. */
export function peek(key: string, { limit }: Limit, cost = 1): { ok: boolean; retryAfterSec: number } {
  const now = Date.now();
  const b = buckets.get(key);
  if (!b || b.resetAt <= now || b.count + cost <= limit) return { ok: true, retryAfterSec: 0 };
  return { ok: false, retryAfterSec: Math.ceil((b.resetAt - now) / 1000) };
}

/** Gives back attempts (one by default), for example when the action failed for reasons outside the user's control. */
export function refund(key: string, n = 1) {
  const b = buckets.get(key);
  if (b) b.count = Math.max(0, b.count - n);
}

export function clear(key: string) {
  buckets.delete(key);
}

/** Bucket shared by every request whose address cannot be trusted. Forging a header can never earn more attempts. */
export const UNTRUSTED_CLIENT = "untrusted";

/**
 * TRUSTED_PROXY_HOPS: how many reverse proxies we control sit in front of the app (Vercel, nginx, Caddy, a load
 * balancer: 1 each; Cloudflare in front of nginx: 2). Each one appends, or overwrites with, the address it saw.
 * Returns undefined when unset or invalid; the startup check (env.ts) reports both in production.
 */
export function trustedProxyHops(value = process.env.TRUSTED_PROXY_HOPS): number | undefined {
  return value !== undefined && /^(10|[0-9])$/.test(value.trim()) ? Number(value.trim()) : undefined;
}

/**
 * The rate-limit key for a client, from the X-Forwarded-For header and the number of trusted proxies.
 *
 * Only the entry written by our own outermost proxy, `hops` places from the right, is trusted. Everything to its
 * left was sent by the client and is ignored. With no trusted proxy (hops = 0) nothing in the header can be
 * trusted: Next.js copies the socket address into it only when the client sent none, so a forged value and a
 * real one look the same. Every such request then shares one bucket.
 * IPv6 addresses are grouped by /64, the block one subscriber usually gets, so one user cannot rotate addresses.
 */
export function clientKeyFrom(forwardedFor: string | null | undefined, hops: number): string {
  if (!(hops > 0)) return UNTRUSTED_CLIENT;
  const entries = (forwardedFor ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  // Fewer entries than proxies: the request did not come through all of them.
  const entry = entries.length >= hops ? entries[entries.length - hops] : undefined;
  return (entry && normaliseIp(entry)) || UNTRUSTED_CLIENT;
}

function normaliseIp(raw: string): string | undefined {
  let s = raw;
  const bracketed = s.match(/^\[([^\]]+)\](?::\d+)?$/);
  if (bracketed) s = bracketed[1];
  else if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(s)) s = s.slice(0, s.lastIndexOf(":")); // IPv4 with a port
  s = s.replace(/%.*$/, ""); // IPv6 zone id
  const mapped = s.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
  if (mapped) s = mapped[1];
  const version = isIP(s);
  if (version === 4) return s;
  if (version === 6) return `${ipv6Prefix64(s)}::/64`;
  return undefined;
}

/** The first four groups of an IPv6 address, written without leading zeros. */
function ipv6Prefix64(s: string): string {
  const [head, tail] = s.toLowerCase().split("::");
  const count = (part?: string) => (part ? part.split(":").reduce((n, g) => n + (g.includes(".") ? 2 : 1), 0) : 0);
  const groups = [...(head ? head.split(":") : []), ...(tail === undefined ? [] : Array(8 - count(head) - count(tail)).fill("0"))];
  return groups.slice(0, 4).map((g) => parseInt(g || "0", 16).toString(16)).join(":");
}

/** The rate-limit key for the client making the current request. See clientKeyFrom. */
export async function clientIp(): Promise<string> {
  const h = await headers();
  return clientKeyFrom(h.get("x-forwarded-for"), trustedProxyHops() ?? 0);
}

/** What is left of one of our own hourly limits, said as ours and never as Google's. */
export async function hourlyLimitMessage(what: string, key: string, l: Limit, need: number): Promise<string> {
  const { left, resetSec } = await quotaLeft(key, l);
  const mins = Math.max(1, Math.ceil(resetSec / 60));
  return `You have reached GMBmirror's own limit of ${l.limit} ${what} an hour (this is not a Google limit). This needs ${need}, and ${left} ${left === 1 ? "is" : "are"} left. The count starts again in about ${mins} minute${mins === 1 ? "" : "s"}.`;
}

/** Counts Google Places requests against the user's own hourly limit. Returns why not, or null when they fit. */
export async function placesBudget(userId: string, cost = 1): Promise<string | null> {
  const key = `places:${userId}`, limit = placesLimit();
  return (await takeShared(key, limit, cost)).ok ? null : hourlyLimitMessage("Google Places requests", key, limit, cost);
}

export function waitMessage(what: string, retryAfterSec: number): string {
  const mins = Math.max(1, Math.ceil(retryAfterSec / 60));
  return `Too many ${what}. Try again in about ${mins} minute${mins === 1 ? "" : "s"}.`;
}

/* ---------------- Shared limits (what the app uses) ---------------- */

/**
 * The same limits, shared by every server instance in Supabase mode (a PostgreSQL table and function), and held in
 * this process's memory in demo mode. On Vercel each function instance has its own memory, so without the shared
 * store a login lockout or a Google budget could be passed by spreading requests over instances.
 */
const shared = () => process.env.APP_MODE === "supabase";
const pg = () => import("./db-pg");

export async function takeShared(key: string, l: Limit, cost = 1): Promise<{ ok: boolean; retryAfterSec: number }> {
  if (!shared()) return take(key, l, cost);
  if (cost > l.limit) return { ok: false, retryAfterSec: Math.ceil(l.windowMs / 1000) };
  const r = (await (await pg()).query<{ ok: boolean; retry_after_sec: number }>("select * from public.take_rate_limit($1, $2, $3, $4)", [key, l.limit, l.windowMs, cost]))[0];
  return { ok: r.ok, retryAfterSec: r.retry_after_sec };
}

export async function peekShared(key: string, l: Limit, cost = 1): Promise<{ ok: boolean; retryAfterSec: number }> {
  if (!shared()) return peek(key, l, cost);
  const r = (await (await pg()).query<{ count: number; reset_at: Date }>("select count, reset_at from public.rate_limits where key = $1", [key]))[0];
  if (!r || r.reset_at.getTime() <= Date.now() || r.count + cost <= l.limit) return { ok: true, retryAfterSec: 0 };
  return { ok: false, retryAfterSec: Math.ceil((r.reset_at.getTime() - Date.now()) / 1000) };
}

/** What is left in the current window, without counting an attempt. */
export async function quotaLeft(key: string, l: Limit): Promise<{ left: number; resetSec: number }> {
  const b = shared()
    ? (await (await pg()).query<{ count: number; reset_at: Date }>("select count, reset_at from public.rate_limits where key = $1", [key])).map((r) => ({ count: r.count, resetAt: r.reset_at.getTime() }))[0]
    : buckets.get(key);
  if (!b || b.resetAt <= Date.now()) return { left: l.limit, resetSec: 0 };
  return { left: Math.max(0, l.limit - b.count), resetSec: Math.ceil((b.resetAt - Date.now()) / 1000) };
}

export async function refundShared(key: string, n = 1): Promise<void> {
  if (!shared()) return refund(key, n);
  await (await pg()).query("update public.rate_limits set count = greatest(count - $2::integer, 0) where key = $1", [key, n]);
}

export async function clearShared(key: string): Promise<void> {
  if (!shared()) return clear(key);
  await (await pg()).query("delete from public.rate_limits where key = $1", [key]);
}

/**
 * Removes limit records whose window ended more than a day ago. Some keys contain an email or client address, so
 * they are not kept longer than needed. Run by the job runner on every pass.
 */
export async function pruneLimits(): Promise<number> {
  if (!shared()) {
    let n = 0;
    for (const [k, b] of buckets) if (b.resetAt < Date.now() - 86_400_000) { buckets.delete(k); n++; }
    return n;
  }
  const rows = await (await pg()).query<{ key: string }>("delete from public.rate_limits where reset_at < now() - interval '1 day' returning key");
  return rows.length;
}

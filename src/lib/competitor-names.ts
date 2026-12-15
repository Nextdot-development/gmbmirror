import "server-only";
import { placeName, PlacesError, validPlaceId } from "./places";
import { PlacesBusy } from "./places-guard";
import { competitorNamesLimit, hourlyLimitMessage, refundShared, takeShared } from "./ratelimit";

/**
 * Names of the competitors a scan recorded. Google allows storing place IDs but not names, so names are read fresh and
 * kept only in this process's memory for a few minutes, never in the database or a log. That stops repeated requests when
 * the page is opened again. With several server instances each has its own short cache.
 */
const cache = new Map<string, { name: string | null; until: number }>();
/** Requests on their way, so two tabs asking together send one request per business. */
const pending = new Map<string, Promise<string | null>>();
const MAX_CACHED = 1000;

/** COMPETITOR_NAME_CACHE_SECONDS: default 10 minutes, at most an hour, 0 to keep nothing. */
function cacheMs(): number {
  const raw = process.env.COMPETITOR_NAME_CACHE_SECONDS?.trim();
  const n = raw ? Number(raw) : NaN;
  return (Number.isFinite(n) && n >= 0 ? Math.min(n, 3600) : 600) * 1000;
}

function cached(id: string): string | null | undefined {
  const c = cache.get(id);
  if (!c) return undefined;
  if (c.until > Date.now()) return c.name;
  cache.delete(id);
  return undefined;
}

function load(id: string): Promise<string | null> {
  const running = pending.get(id);
  if (running) return running;
  const p = placeName(id).then((name) => {
    const ms = cacheMs();
    if (ms) {
      const now = Date.now();
      for (const [k, v] of cache) if (v.until <= now || cache.size >= MAX_CACHED) cache.delete(k);
      cache.set(id, { name, until: now + ms });
    }
    return name;
  }).finally(() => pending.delete(id));
  pending.set(id, p);
  return p;
}

export type CompetitorNames = {
  names: Record<string, string>;
  /** Google has no name for these any more. Asking again would not help. */
  gone: string[];
  error?: string;
  /** app_limit: the user's own limit. google_quota: Google's project quota. busy: our shared per-minute guard. google: any other Google failure. */
  reason?: "app_limit" | "google_quota" | "busy" | "google";
  retryAfterSec?: number;
};

/**
 * Names for up to 5 saved place IDs. One Place Details request for each business not in the cache, all counted against
 * the user's own hourly limit. Names that did load are returned even when others failed. Nothing is retried here.
 */
export async function competitorNames(userId: string, placeIds: string[]): Promise<CompetitorNames> {
  const ids = [...new Set(placeIds)].filter(validPlaceId).slice(0, 5);
  const out: CompetitorNames = { names: {}, gone: [] };
  const put = (id: string, name: string | null) => { if (name) out.names[id] = name; else out.gone.push(id); };
  const ask: string[] = [];
  for (const id of ids) {
    const hit = cached(id);
    if (hit === undefined) ask.push(id); else put(id, hit);
  }
  if (!ask.length) return out;

  const fresh = ask.filter((id) => !pending.has(id)).length;
  const key = `competitor-names:${userId}`;
  if (fresh) {
    const limit = competitorNamesLimit();
    const rl = await takeShared(key, limit, fresh);
    if (!rl.ok) return { ...out, error: await hourlyLimitMessage("competitor names", key, limit, fresh), reason: "app_limit", retryAfterSec: rl.retryAfterSec };
  }
  const results = await Promise.allSettled(ask.map(load));
  const errors: unknown[] = [];
  results.forEach((r, i) => (r.status === "fulfilled" ? put(ask[i], r.value) : errors.push(r.reason)));
  if (errors.length) {
    // Held back before reaching Google: not counted against the user.
    const held = errors.filter((x) => x instanceof PlacesBusy);
    if (held.length) await refundShared(key, Math.min(held.length, fresh));
    const e = errors.find((x) => x instanceof PlacesError && x.quota) ?? held[0] ?? errors[0];
    out.error = e instanceof Error ? e.message : "Google Places could not be reached.";
    out.reason = e instanceof PlacesBusy ? (e.cause === "guard" ? "busy" : "google_quota") : e instanceof PlacesError && e.quota ? "google_quota" : "google";
    if (e instanceof PlacesBusy) out.retryAfterSec = e.retryAfterSec;
  }
  return out;
}

/** For tests: forget every name. */
export function resetCompetitorNames() {
  cache.clear();
  pending.clear();
}

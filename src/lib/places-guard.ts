import "server-only";
import { clear, peekShared, placesMinuteLimit, takeShared } from "./ratelimit";

/**
 * The app's side of Google's per-minute quota. Google counts requests for the whole Google Cloud project, so per-user
 * limits alone cannot keep the app under it. Every Places request is counted here before it is sent, in one count
 * shared by all users and (Supabase mode) all server instances; counting is one atomic step in the database, so
 * requests arriving together cannot slip past the limit. If the count cannot be read, nothing is sent.
 *
 * After a 429 from Google, requests to that method pause for everyone until Google's retry time. A refused request is
 * never queued or repeated here: the caller reports it, and the owner or a later job tries again.
 */

/** Google's methods, which each have their own quota. The older API is a separate one. */
export type PlacesMethod = "search" | "details" | `old-${string}`;

const countKey = (m: PlacesMethod) => `places-minute:${m}`;
const pauseKey = (m: PlacesMethod) => `places-pause:${m}`;
const PAUSE = (ms: number) => ({ limit: 1, windowMs: ms });

/** Google's own quota for the whole project, worded so it is never mistaken for one of our per-user limits. */
export const GOOGLE_QUOTA = "Google's own quota for GMBmirror's Google Cloud project is used up. This is not your GMBmirror limit.";

/** Held back here: nothing was sent to Google. `cause`: Google said its quota is used up, or our own shared count is full. */
export class PlacesBusy extends Error {
  readonly cause: "google_quota" | "guard";
  readonly retryAfterSec: number;
  constructor(cause: "google_quota" | "guard", retryAfterSec: number) {
    const when = `Nothing was sent to Google. Try again in about ${retryAfterSec} second${retryAfterSec === 1 ? "" : "s"}.`;
    super(cause === "google_quota" ? `${GOOGLE_QUOTA} ${when}` : `GMBmirror is busy: all users together have reached its safety limit of Google requests for this minute. This is not your own limit. ${when}`);
    this.name = "PlacesBusy";
    this.cause = cause;
    this.retryAfterSec = retryAfterSec;
  }
}

/** Counts `n` requests that are about to be sent, all or none. Throws PlacesBusy when they must not be sent now. */
export async function reservePlaces(method: PlacesMethod, n = 1): Promise<void> {
  const pause = await peekShared(pauseKey(method), PAUSE(0));
  if (!pause.ok) throw new PlacesBusy("google_quota", pause.retryAfterSec);
  const r = await takeShared(countKey(method), placesMinuteLimit(), n);
  if (r.ok) return;
  console.error(`[places] ${n} ${method} request(s) held back: the shared per-minute guard is full`);
  throw new PlacesBusy("guard", r.retryAfterSec);
}

/**
 * Google answered 429. `retrySec`: Google's own retry time, if it gave one; otherwise a minute, or 15 minutes for a daily
 * quota (short enough to notice soon when the quota is raised). Never throws: Google's error is the one to report.
 */
export async function pausePlaces(method: PlacesMethod, retrySec: number | undefined, daily: boolean): Promise<void> {
  const sec = Math.min(3600, Math.max(1, Math.ceil(retrySec ?? (daily ? 900 : 60))));
  await takeShared(pauseKey(method), PAUSE(sec * 1000)).catch((e) => console.error("[places] pause not saved:", e instanceof Error ? e.message : e));
}

/** For tests: forget every count and pause held in memory. */
export function resetPlacesGuard() {
  for (const m of ["search", "details", "old-details", "old-textsearch", "old-findplacefromtext"] as const) {
    clear(countKey(m));
    clear(pauseKey(m));
  }
}

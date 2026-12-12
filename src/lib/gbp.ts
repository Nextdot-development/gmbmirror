import "server-only";
import { db, type Scope } from "./store";
import { env } from "./env";
import { accessToken, sameGrant, sampleReviews } from "./google";
import {
  checkLocation, fetchInsights, fetchMonthly, GbpError, getProfile, getReview, listAccounts, listLocations, listPosts, listReviews,
  type GbpLocation, type GbpPost, type ReviewPage,
} from "./gbp-api";
import type { GbpArea, GoogleConnection, Review, SourcedField } from "./types";
import { applyGoogleProfile, snapshotFrom } from "./business-sync";
import { profileScore } from "./profile-score";
import { tagHistory } from "./listing-history";
import { live, type LiveConnection } from "./gbp-state";

export { autoLocation, gbpStatus, live, locationFields, type GbpStatus, type LiveConnection } from "./gbp-state";

/**
 * The Business Profile integration as the app uses it: connection state, token refresh, and each feature,
 * recording the last successful sync and the last error per area. Live calls happen only when OAuth is set up,
 * GBP_API_APPROVED=true, the owner connected Google, and a location is chosen. Otherwise nothing calls Google.
 */

/**
 * Saves only the fields given, on top of what is stored now, and only if it is still the same sign-in
 * (`connectedAt`). A slow request that started before a disconnect or a new sign-in must not write the old
 * connection back over the new one.
 */
async function patchConnection(scope: Scope, connectedAt: string, patch: Partial<GoogleConnection> | ((cur: GoogleConnection) => Partial<GoogleConnection>)) {
  await db.updateGoogle(scope, connectedAt, (cur) => ({ ...cur, ...(typeof patch === "function" ? patch(cur) : patch) }));
}

/**
 * Runs one Google feature with a fresh access token. Saves a refreshed token, marks the connection for
 * reconnecting when Google refuses the sign-in, and records the last success or failure for the area.
 */
export async function withGoogle<T>(scope: Scope, conn: GoogleConnection, area: GbpArea, fn: (token: string) => Promise<T>): Promise<T> {
  try {
    const { token, updated } = await accessToken(conn);
    if (updated) {
      conn.tokens = updated;
      await patchConnection(scope, conn.connectedAt, { tokens: updated });
    }
    const out = await fn(token);
    // The sync time is saved at most once a minute per area (and always when it clears an error), to keep writes low.
    const last = conn.lastSync?.[area];
    const clearsError = conn.lastError?.area === area;
    if (clearsError || !last || Date.now() - Date.parse(last) > 60_000) {
      await patchConnection(scope, conn.connectedAt, (cur) => ({ lastSync: { ...(cur.lastSync ?? {}), [area]: new Date().toISOString() }, ...(clearsError ? { lastError: undefined } : {}) }));
    }
    return out;
  } catch (e) {
    const err = e instanceof GbpError ? e : new GbpError("network");
    if (!(e instanceof GbpError)) console.error("[gbp] unexpected error", e instanceof Error ? e.message : e);
    await patchConnection(scope, conn.connectedAt, {
      lastError: { area, at: new Date().toISOString(), message: err.message },
      ...(err.kind === "reconnect" || err.kind === "scope" ? { needsReconnect: true } : {}),
    });
    throw err;
  }
}

const message = (e: unknown) => (e instanceof Error ? e.message : "Google could not be reached.");

/* ---------------- locations ---------------- */

export async function discoverLocations(token: string): Promise<{ locations: GbpLocation[]; truncated: boolean }> {
  const accounts = await listAccounts(token);
  const found = await listLocations(token, accounts);
  return { locations: found.locations, truncated: found.truncated || Boolean(accounts.truncated) };
}

/** Every Business Profile location the connected Google account can manage. */
export async function fetchLocations(scope: Scope): Promise<{ locations: GbpLocation[]; truncated?: boolean; error?: string }> {
  const conn = await db.getGoogle(scope);
  if (!conn || !env.googleConfigured() || !env.gbpApproved() || conn.needsReconnect) return { locations: [] };
  try {
    return await withGoogle(scope, conn, "locations", discoverLocations);
  } catch (e) {
    return { locations: [], error: message(e) };
  }
}

/* ---------------- profile ---------------- */

/** A stored profile older than this is read from Google again when a page needs it. */
export const PROFILE_MAX_AGE_MS = 6 * 60 * 60_000;

export type SyncResult = { changed: SourcedField[]; placeIdChanged?: boolean; error?: string };

/**
 * Reads the selected location's profile (and Google's rating and review count) and stores it on the connection,
 * replacing any earlier snapshot. Then fills the business details under the rules in business-sync.ts: the owner's
 * own values are never overwritten. If the location's Place ID differs from the business's, the location wins (it is
 * the listing the owner manages) and earlier audits and scans stay labelled with the old listing.
 */
export async function syncBusinessFromGoogle(scope: Scope): Promise<SyncResult> {
  const conn = await db.getGoogle(scope);
  if (!live(conn)) return { changed: [] };
  const location = conn.locationName;
  let snap;
  try {
    snap = await withGoogle(scope, conn, "profile", async (t) => {
      const profile = await getProfile(t, location);
      // The rating and review count are a nice-to-have: the profile is still saved if the reviews call fails.
      const page = await listReviews(t, conn.accountName, location, undefined, 1).catch(() => undefined);
      return snapshotFrom(profile, location, { rating: page?.averageRating, count: page?.totalReviewCount });
    });
  } catch (e) {
    return { changed: [], error: message(e) };
  }
  // Saved only for the same sign-in and the same location (the owner may have switched while Google answered).
  let saved = false;
  await db.updateGoogle(scope, conn.connectedAt, (cur) => {
    if (cur.locationName !== location) return cur;
    saved = true;
    return { ...cur, profile: snap };
  });
  if (!saved) return { changed: [] };
  // Business Profile score history: one entry a day per Google location, so locations never mix.
  const score = profileScore(snap).score;
  const scores = await db.getLocal<{ at: string; score: number; location: string }[]>(scope, "gbp_scores", []);
  await db.saveLocal(scope, "gbp_scores", [{ at: snap.fetchedAt, score, location: snap.location },
    ...scores.filter((x) => !(x.location === snap.location && x.at.slice(0, 10) === snap.fetchedAt.slice(0, 10)))].slice(0, 400));
  // Rating and review count history (one entry a day), for review growth in reports.
  if (snap.reviewCount !== undefined || snap.rating !== undefined) {
    const stats = await db.getLocal<{ at: string; rating?: number; count?: number }[]>(scope, "review_stats", []);
    const day = snap.fetchedAt.slice(0, 10);
    await db.saveLocal(scope, "review_stats", [{ at: snap.fetchedAt, rating: snap.rating, count: snap.reviewCount }, ...stats.filter((x) => x.at.slice(0, 10) !== day)].slice(0, 400));
  }
  const b = await db.getBusiness(scope);
  if (!b) return { changed: [] };
  const { business, changed, placeId } = applyGoogleProfile(b, snap);
  if (placeId) {
    if (b.placeId) await db.savePlaces(scope, tagHistory(await db.getPlaces(scope), b.placeId));
    business.placeId = placeId;
  }
  if (changed.length || placeId || JSON.stringify(business.sources) !== JSON.stringify(b.sources)) await db.saveBusiness(scope, business);
  return { changed, placeIdChanged: Boolean(placeId) };
}

/** The stored snapshot for the selected location, read again from Google when missing or old. */
export async function currentProfile(scope: Scope): Promise<{ conn: GoogleConnection | null; error?: string }> {
  let conn = await db.getGoogle(scope);
  if (!live(conn)) return { conn };
  const snap = conn.profile;
  const stale = !snap || snap.location !== conn.locationName || Date.now() - Date.parse(snap.fetchedAt) > PROFILE_MAX_AGE_MS;
  // After a recent failure, wait 10 minutes before asking Google again on page views.
  const recentFailure = conn.lastError?.area === "profile" && Date.now() - Date.parse(conn.lastError.at) < 10 * 60_000;
  if (!stale || (recentFailure && snap?.location === conn.locationName)) return { conn };
  const r = await syncBusinessFromGoogle(scope);
  conn = await db.getGoogle(scope);
  return { conn, error: r.error };
}

/* ---------------- reviews ---------------- */

export type ReviewsResult = { reviews: Review[]; source: "google_api" | "sample"; error?: string } & Partial<Omit<ReviewPage, "reviews">>;

/** One page of reviews from Google, or the labelled samples when live access is not on. */
export async function loadReviews(scope: Scope, pageToken?: string): Promise<ReviewsResult> {
  const conn = await db.getGoogle(scope);
  if (!live(conn)) return { reviews: sampleReviews(), source: "sample" };
  try {
    const page = await withGoogle(scope, conn, "reviews", (t) => listReviews(t, conn.accountName, conn.locationName, pageToken));
    return { ...page, source: "google_api" };
  } catch (e) {
    return { reviews: [], source: "google_api", error: message(e) };
  }
}

/**
 * The review a reply is for. For a live location it is read from Google by name, and must belong to the selected
 * location: the submitted id is never trusted on its own. Otherwise it must be one of the samples.
 */
export async function findReview(scope: Scope, id: string): Promise<{ review?: Review; conn?: LiveConnection; error?: string }> {
  const conn = await db.getGoogle(scope);
  if (!live(conn)) {
    const review = sampleReviews().find((r) => r.id === id);
    return review ? { review } : { error: "That review could not be found. Reload the page and try again." };
  }
  if (!id.startsWith(`${conn.accountName}/${conn.locationName}/reviews/`) || !/^[\w/-]+$/.test(id)) {
    return { error: "That review does not belong to your selected location." };
  }
  try {
    return { review: await withGoogle(scope, conn, "reviews", (t) => getReview(t, id)), conn };
  } catch (e) {
    return { error: message(e) };
  }
}

/* ---------------- posts ---------------- */

/** The selected location's posts on Google, to show each published post's current state. */
export async function loadGooglePosts(scope: Scope): Promise<{ posts?: GbpPost[]; error?: string }> {
  const conn = await db.getGoogle(scope);
  if (!live(conn)) return {};
  try {
    return { posts: await withGoogle(scope, conn, "posts", (t) => listPosts(t, conn.accountName, conn.locationName)) };
  } catch (e) {
    return { error: message(e) };
  }
}

/* ---------------- insights ---------------- */

/** Insights older than this are fetched again when the Google page opens. */
export const INSIGHTS_MAX_AGE_MS = 12 * 60 * 60_000;

/** Fetches the last 28 days of performance (and the 28 before) and keeps them on the connection. */
export async function refreshInsights(scope: Scope): Promise<{ error?: string }> {
  const conn = await db.getGoogle(scope);
  if (!live(conn)) return { error: "Connect Google and choose a location first." };
  const location = conn.locationName;
  try {
    const insights = await withGoogle(scope, conn, "insights", async (t) => {
      const i = await fetchInsights(t, location);
      // The monthly trend is extra: the 28-day figures are still saved if it fails.
      const monthly = await fetchMonthly(t, location).catch(() => undefined);
      return monthly ? { ...i, monthly } : i;
    });
    // Saved only if it is the same sign-in and the owner did not switch location while Google was answering.
    await db.updateGoogle(scope, conn.connectedAt, (cur) => (cur.locationName === location ? { ...cur, insights } : cur));
    return {};
  } catch (e) {
    return { error: message(e) };
  }
}

/* ---------------- business directory: refresh and access checks ---------------- */

export type DirectoryResult = {
  /** App locations whose Google location was checked against Google's current list. */
  checked: number;
  /** Their ids, when Google no longer lists their location for this sign-in. */
  lost: string[];
  /** Locations Google lists that are not in the app yet. */
  available: GbpLocation[];
  truncated: boolean;
  error?: string;
};

/**
 * "Refresh businesses": asks Google once per sign-in (locations sharing a grant share one listing) which accounts and
 * locations it can manage, then records on each app location whether its chosen Google location is still there. A
 * location Google stopped listing is marked lost: nothing is published there and no other location is chosen in its
 * place. Nothing is marked when Google could not answer, or when the listing was cut short (absent is then unknown).
 */
export async function refreshDirectory(userId: string, ids: string[]): Promise<DirectoryResult> {
  const out: DirectoryResult = { checked: 0, lost: [], available: [], truncated: false };
  if (!env.googleConfigured() || !env.gbpApproved()) return out;
  const conns = (await Promise.all(ids.map(async (loc) => ({ loc, conn: await db.getGoogle({ userId, loc }) }))))
    .filter((x): x is { loc: string; conn: GoogleConnection } => Boolean(x.conn && !x.conn.needsReconnect));
  const groups: { loc: string; conn: GoogleConnection }[][] = [];
  for (const x of conns) {
    const g = groups.find((grp) => sameGrant(grp[0].conn, x.conn));
    if (g) g.push(x);
    else groups.push([x]);
  }
  const used = new Set(conns.map((x) => x.conn.locationName).filter(Boolean));
  const seen = new Set<string>();
  for (const group of groups) {
    const lead = group[0];
    let found: { locations: GbpLocation[]; truncated: boolean };
    try {
      found = await withGoogle({ userId, loc: lead.loc }, lead.conn, "locations", discoverLocations);
    } catch (e) {
      out.error = message(e);
      continue;
    }
    out.truncated ||= found.truncated;
    for (const l of found.locations) {
      if (!used.has(l.location) && !seen.has(l.location)) out.available.push(l);
      seen.add(l.location);
    }
    const checkedAt = new Date().toISOString();
    for (const { loc, conn } of group) {
      if (!conn.locationName) continue;
      const hit = found.locations.find((l) => l.location === conn.locationName);
      if (!hit && found.truncated) continue;
      out.checked++;
      if (!hit) out.lost.push(loc);
      await patchConnection({ userId, loc }, conn.connectedAt, hit
        ? { access: { state: "ok", checkedAt }, locationTitle: hit.title, locationAddress: hit.address || undefined, ...(hit.account === conn.accountName ? { accountTitle: hit.accountName, accountType: hit.accountType } : {}) }
        : { access: { state: "lost", checkedAt } });
    }
  }
  return out;
}

/**
 * Before publishing: one small read of the target location. Google refusing it (no permission, or the location is
 * gone) marks the location lost and stops the publication; a temporary problem is thrown for the caller to retry.
 */
export async function verifyAccess(scope: Scope, conn: LiveConnection): Promise<{ ok: true } | { ok: false; reason: string }> {
  try {
    await withGoogle(scope, conn, "locations", (t) => checkLocation(t, conn.locationName));
    if (conn.access?.state !== "ok") await patchConnection(scope, conn.connectedAt, { access: { state: "ok", checkedAt: new Date().toISOString() } });
    return { ok: true };
  } catch (e) {
    if (e instanceof GbpError && (e.kind === "permission" || e.kind === "not_found")) {
      await patchConnection(scope, conn.connectedAt, { access: { state: "lost", checkedAt: new Date().toISOString() } });
      return { ok: false, reason: "Your Google account can no longer manage this business location, so nothing was published. Check its access in Google Business Profile, then use Refresh businesses." };
    }
    throw e;
  }
}

/**
 * The Google sign-in that lists the businesses to add: the current location's when it is connected, otherwise the
 * first connected location's. Server side only; its tokens never leave the server.
 */
export async function directorySource(userId: string, ids: string[], active: string): Promise<{ scope: Scope; conn: LiveConnection } | null> {
  for (const loc of [active, ...ids.filter((x) => x !== active)]) {
    const scope = { userId, loc };
    const conn = await db.getGoogle(scope);
    if (live(conn)) return { scope, conn };
  }
  return null;
}

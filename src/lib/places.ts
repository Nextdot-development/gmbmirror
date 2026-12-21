import "server-only";
import { typeMatchesCategory } from "./business";
import type { Business, CompetitorMetric, GoogleVerdict, KeywordResult } from "./types";
import { analyseCompetitors, metricsForHistory, type Comparable } from "./competition";
import { DEPTH, searchFor, TOP, rivalsAbove } from "./keywords";
import { GRID_LANGUAGE, GRID_REGION, gridLeaders, gridPoints, gridSpacingKm, validPoint } from "./grid";
import { GOOGLE_QUOTA, pausePlaces, reservePlaces, resetPlacesGuard } from "./places-guard";
import type { GridLeader, GridPoint, LatLng } from "./types";

/**
 * Google Places API (New), called only from the server with GOOGLE_PLACES_API_KEY, with the older Places API as a
 * fallback when Google refuses the new one (see "Older Places API" below; the visibility grid never uses it).
 * Every new-API request sends a minimal X-Goog-FieldMask so only the fields we show are billed; older-API requests
 * name the fields where that API allows it (Details, Find Place; its Text Search returns fixed fields).
 * Terms: place IDs may be stored, and coordinates for at most 30 days. We also keep our own scores, positions, counts
 * and timestamps. Everything else is fetched fresh.
 */
const BASE = "https://places.googleapis.com/v1";
/** GOOGLE_PLACES_BASE_URL exists only so the browser tests can point at a local stand-in; leave it unset otherwise. */
const base = () => process.env.GOOGLE_PLACES_BASE_URL || BASE;
const TIMEOUT_MS = 20_000;

export const placesConfigured = () => Boolean(process.env.GOOGLE_PLACES_API_KEY);

type GoogleError = { status?: string; message?: string; details?: { reason?: string; metadata?: Record<string, string>; retryDelay?: string }[] };

/** What to change for each reason Google gives. Reasons come from google.rpc.ErrorInfo. */
const REASON_HELP: Record<string, string> = {
  ACCESS_DENIED:
    "Google denied Places API (New) for this key. In Google Cloud, open the key's project and enable \"Places API (New)\" (it is separate from the older \"Places API\"). If the key has API restrictions, add Places API (New) to its allowed APIs.",
  SERVICE_DISABLED: "Places API (New) is not enabled in the key's Google Cloud project. Enable \"Places API (New)\" in APIs & Services, then wait a few minutes.",
  API_KEY_SERVICE_BLOCKED: "This key is restricted to other APIs. In Google Cloud > Credentials, edit the key and add \"Places API (New)\" to its API restrictions.",
  API_KEY_HTTP_REFERRER_BLOCKED: "This key only works from certain websites, but the app calls Google from its server. Change the key's application restriction to None or to the server's IP address.",
  API_KEY_IP_ADDRESS_BLOCKED: "This key only works from certain IP addresses, and this server's address is not one of them. Add the server's IP address to the key.",
  API_KEY_ANDROID_APP_BLOCKED: "This key is restricted to an Android app. Use a key with no application restriction or an IP restriction.",
  API_KEY_IOS_APP_BLOCKED: "This key is restricted to an iOS app. Use a key with no application restriction or an IP restriction.",
  API_KEY_INVALID: "Google says GOOGLE_PLACES_API_KEY is not a valid key. Copy it again from Google Cloud > Credentials.",
  BILLING_DISABLED: "Billing is not enabled on the key's Google Cloud project. Link a billing account, then try again.",
};

/** Google's retry delay in seconds, and whether the quota is per minute or per day, as far as Google says. */
function quotaTiming(g: GoogleError): { delay?: number; unit: string } {
  const delay = Number(g.details?.find((d) => d.retryDelay)?.retryDelay?.match(/^(\d+(?:\.\d+)?)s$/)?.[1]);
  return { delay: delay > 0 ? delay : undefined, unit: g.details?.find((d) => d.metadata?.quota_unit)?.metadata?.quota_unit ?? "" };
}
/** When to come back, only as far as Google says. */
function quotaHelp(g: GoogleError): string {
  const { delay, unit } = quotaTiming(g);
  const when = delay
    ? `Google says to try again in ${Math.ceil(delay)} second${Math.ceil(delay) === 1 ? "" : "s"}.`
    : unit.includes("/min/") ? "It is a per-minute quota, so try again in a minute."
    : unit.includes("/d/") ? "It is a daily quota, so try again tomorrow, or raise it in Google Cloud."
    : "Try again later, or raise the quota in Google Cloud.";
  return `${GOOGLE_QUOTA} ${when}`;
}

/** A Places failure with Google's own status, reason and message, never the key. */
export class PlacesError extends Error {
  readonly httpStatus: number;
  readonly google: GoogleError;
  constructor(httpStatus: number, google: GoogleError, key = "") {
    const reason = google.details?.find((d) => d.reason)?.reason ?? "";
    const status = google.status ?? "";
    const said = (google.message ?? "").split(key || "\u0000").join("[key]").replace(/AIza[0-9A-Za-z_-]{20,}/g, "[key]").slice(0, 200);
    const code = [httpStatus, status, reason].filter(Boolean).join(" ");
    let help = REASON_HELP[reason];
    if (!help) {
      if (httpStatus === 429 || status === "RESOURCE_EXHAUSTED") help = quotaHelp(google);
      else if (httpStatus === 404 || status === "NOT_FOUND") help = "Google could not find this place. Search for your business again in Settings.";
      else if (httpStatus === 400) help = "Google Places could not use this request. Check the Place ID or the search words.";
      else if (httpStatus === 401 || httpStatus === 403) help = "Google Places refused the request.";
      else help = "Google Places is having problems. Try again in a few minutes.";
    }
    super(`${help} (Google: ${code}${said ? `, "${said}"` : ""})`);
    this.name = "PlacesError";
    this.httpStatus = httpStatus;
    this.google = google;
  }
  /** Google's project quota or rate limit (429), as opposed to one of our own limits. */
  get quota() {
    return this.httpStatus === 429 || this.google.status === "RESOURCE_EXHAUSTED";
  }
  /** True when the key or project is not allowed to use Places API (New). */
  get denied() {
    const reason = this.google.details?.find((d) => d.reason)?.reason ?? "";
    return this.httpStatus === 403 && ["ACCESS_DENIED", "SERVICE_DISABLED", "API_KEY_SERVICE_BLOCKED"].includes(reason);
  }
}

/** Place IDs are opaque tokens; reject anything that could change the URL path. */
export const validPlaceId = (id: string) => /^[A-Za-z0-9_-]{10,300}$/.test(id);

/** `reserved`: the caller has already counted this request with reservePlaces. */
async function places<T>(path: string, mask: string, body?: unknown, reserved = false): Promise<T> {
  const key = process.env.GOOGLE_PLACES_API_KEY;
  if (!key) throw new Error("Google Places is not set up. Add GOOGLE_PLACES_API_KEY to the server settings.");
  const method = body ? "search" : "details";
  if (!reserved) await reservePlaces(method);
  let res: Response;
  try {
    res = await fetch(`${base()}${path}`, {
      method: body ? "POST" : "GET",
      headers: { "content-type": "application/json", "X-Goog-Api-Key": key, "X-Goog-FieldMask": mask },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
      cache: "no-store",
    });
  } catch (e) {
    if (e instanceof Error && e.name === "TimeoutError") throw new Error("Google Places did not answer in time. Try again.");
    throw new Error("Could not reach Google Places. Check the connection and try again.");
  }
  if (!res.ok) {
    let err: GoogleError = {};
    try {
      err = ((await res.json()) as { error?: GoogleError }).error ?? {};
    } catch {
      /* no JSON body */
    }
    const failed = new PlacesError(res.status, err, key);
    const { delay, unit } = quotaTiming(err);
    if (failed.quota) await pausePlaces(method, delay, unit.includes("/d/"));
    throw failed;
  }
  try {
    return (await res.json()) as T;
  } catch {
    throw new Error("Google Places sent a response that could not be read. Try again.");
  }
}

type RawPlace = {
  id: string;
  displayName?: { text?: string };
  formattedAddress?: string;
  rating?: number;
  userRatingCount?: number;
  photos?: unknown[];
  /** True when the source returns at most one photo per place (older API search results), so the count is unknown. */
  photosLimited?: boolean;
  regularOpeningHours?: unknown;
  websiteUri?: string;
  nationalPhoneNumber?: string;
  primaryType?: string;
  primaryTypeDisplayName?: { text?: string };
  businessStatus?: string;
  location?: { latitude: number; longitude: number };
};

/** `photos` is undefined when the source can't tell how many photos a place has. */
/** `photos`, `website`, `phone` and `hours` are undefined when the source does not say. */
export type PlaceSummary = {
  id: string; name: string; address?: string; rating?: number; reviews: number; photos?: number; type?: string;
  website?: boolean; phone?: boolean; hours?: boolean;
};

const summary = (p: RawPlace): PlaceSummary => ({
  id: p.id,
  name: p.displayName?.text ?? "Unnamed place",
  address: p.formattedAddress,
  rating: p.rating,
  reviews: p.userRatingCount ?? 0,
  photos: p.photosLimited ? undefined : (p.photos?.length ?? 0),
  type: p.primaryTypeDisplayName?.text ?? p.primaryType,
  // The older API's search results leave these out, so there they are unknown rather than missing.
  website: p.photosLimited ? undefined : Boolean(p.websiteUri),
  phone: p.photosLimited ? undefined : Boolean(p.nationalPhoneNumber),
  hours: p.photosLimited && !p.regularOpeningHours ? undefined : Boolean(p.regularOpeningHours),
});

/** The comparable fields of a place, with undefined wherever Google did not say. */
const comparable = (p: RawPlace): Comparable => ({
  id: p.id,
  rating: p.rating,
  reviews: p.userRatingCount,
  photos: p.photosLimited ? undefined : p.photos ? p.photos.length : undefined,
  website: p.photosLimited ? undefined : Boolean(p.websiteUri),
  phone: p.photosLimited ? undefined : Boolean(p.nationalPhoneNumber),
  hours: p.photosLimited && !p.regularOpeningHours ? undefined : Boolean(p.regularOpeningHours),
});

async function textSearch(textQuery: string, mask: string, extra: Record<string, unknown> = {}, reserved = false): Promise<RawPlace[]> {
  const j = await places<{ places?: RawPlace[] }>("/places:searchText", mask, { textQuery, ...extra }, reserved);
  return j.places ?? [];
}

/* ---------------- Older Places API (fallback) ---------------- */

/*
 * Every feature except the visibility grid uses Places API (New) first. When Google refuses it for this key (403 ACCESS_DENIED,
 * SERVICE_DISABLED or API_KEY_SERVICE_BLOCKED), the same request goes to the older Places API, which uses the
 * same Place IDs. After a refusal the app skips the new API for 10 minutes, then tries it again, so it switches
 * back by itself once Google allows it. The older API needs the key in the URL, so its URLs are never logged or shown.
 */
const LEGACY = "https://maps.googleapis.com/maps/api/place";
const NEW_API_RETRY_MS = 10 * 60_000;
let newApiDeniedUntil = 0;

type LegacyResult = {
  place_id: string;
  name?: string;
  formatted_address?: string;
  rating?: number;
  user_ratings_total?: number;
  photos?: unknown[];
  opening_hours?: unknown;
  website?: string;
  formatted_phone_number?: string;
  business_status?: string;
  types?: string[];
  geometry?: { location?: { lat: number; lng: number } };
};

// Broad groups the older API lists alongside (often before) the specific type, for example ["health", "hospital"].
const GENERIC_TYPES = new Set(["point_of_interest", "establishment", "health", "food", "store", "finance", "place_of_worship", "geocode", "political"]);

/** Maps an older-API place onto the Places API (New) shape the features use. */
export function fromLegacy(r: LegacyResult, photosLimited = false): RawPlace {
  const type = r.types?.find((t) => !GENERIC_TYPES.has(t)) ?? r.types?.find((t) => t !== "point_of_interest" && t !== "establishment");
  const label = type ? type.charAt(0).toUpperCase() + type.slice(1).replace(/_/g, " ") : undefined;
  const loc = r.geometry?.location;
  return {
    id: r.place_id,
    displayName: r.name ? { text: r.name } : undefined,
    formattedAddress: r.formatted_address,
    rating: r.rating,
    userRatingCount: r.user_ratings_total,
    photos: r.photos,
    photosLimited,
    regularOpeningHours: r.opening_hours,
    websiteUri: r.website,
    nationalPhoneNumber: r.formatted_phone_number,
    primaryType: type,
    primaryTypeDisplayName: label ? { text: label } : undefined,
    businessStatus: r.business_status,
    location: loc ? { latitude: loc.lat, longitude: loc.lng } : undefined,
  };
}

const LEGACY_HELP: Record<string, string> = {
  OVER_QUERY_LIMIT: `${GOOGLE_QUOTA} Try again later, or raise the quota in Google Cloud.`,
  NOT_FOUND: "Google could not find this place. Search for your business again in Settings.",
  INVALID_REQUEST: "Google Places could not use this request. Check the Place ID or the search words.",
  REQUEST_DENIED: "Google refused the older Places API for this key too.",
  UNKNOWN_ERROR: "Google Places is having problems. Try again in a few minutes.",
};

/** An older-API failure, with Google's status and message, never the key. */
export class LegacyPlacesError extends Error {
  readonly status: string;
  constructor(status: string, message = "", key = "") {
    const said = message.split(key || "\u0000").join("[key]").replace(/AIza[0-9A-Za-z_-]{20,}/g, "[key]").slice(0, 200);
    super(`${LEGACY_HELP[status] ?? "Google Places could not answer. Try again."} (Google, older Places API: ${status}${said ? `, "${said}"` : ""})`);
    this.name = "LegacyPlacesError";
    this.status = status;
  }
  get denied() {
    return this.status === "REQUEST_DENIED";
  }
}

async function legacy<T extends { status?: string; error_message?: string }>(endpoint: string, params: Record<string, string>): Promise<T> {
  const key = process.env.GOOGLE_PLACES_API_KEY;
  if (!key) throw new Error("Google Places is not set up. Add GOOGLE_PLACES_API_KEY to the server settings.");
  const method = `old-${endpoint}` as const;
  await reservePlaces(method);
  const url = new URL(`${LEGACY}/${endpoint}/json`);
  url.search = new URLSearchParams({ ...params, key }).toString();
  let res: Response;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), cache: "no-store" });
  } catch (e) {
    if (e instanceof Error && e.name === "TimeoutError") throw new Error("Google Places did not answer in time. Try again.");
    throw new Error("Could not reach Google Places. Check the connection and try again.");
  }
  let j: T;
  try {
    j = (await res.json()) as T;
  } catch {
    throw new Error("Google Places sent a response that could not be read. Try again.");
  }
  if (j.status === "OK" || j.status === "ZERO_RESULTS") return j;
  if (j.status === "OVER_QUERY_LIMIT") await pausePlaces(method, undefined, false);
  throw new LegacyPlacesError(j.status ?? `HTTP ${res.status}`, j.error_message, key);
}

async function legacyDetails(placeId: string, fields: string): Promise<RawPlace> {
  const j = await legacy<{ status?: string; result?: LegacyResult }>("details", { place_id: placeId, fields });
  if (!j.result) throw new LegacyPlacesError("NOT_FOUND");
  return fromLegacy(j.result);
}

/** Older Text Search: up to 20 results. Its results carry at most one photo each, so photo counts are unknown. */
async function legacyTextSearch(query: string, bias?: { latitude: number; longitude: number; radiusM: number }): Promise<RawPlace[]> {
  const params: Record<string, string> = { query };
  if (bias) Object.assign(params, { location: `${bias.latitude},${bias.longitude}`, radius: String(Math.round(bias.radiusM)) });
  const j = await legacy<{ status?: string; results?: LegacyResult[] }>("textsearch", params);
  return (j.results ?? []).map((r) => fromLegacy(r, true));
}

/** Runs the Places API (New) version, or the older API when Google refuses the new one for this key. */
async function newOrLegacy<T>(modern: () => Promise<T>, older: () => Promise<T>): Promise<T> {
  let refused: PlacesError | undefined;
  if (Date.now() >= newApiDeniedUntil) {
    try {
      const out = await modern();
      newApiDeniedUntil = 0;
      return out;
    } catch (e) {
      if (!(e instanceof PlacesError) || !e.denied) throw e;
      refused = e;
      newApiDeniedUntil = Date.now() + NEW_API_RETRY_MS;
    }
  }
  try {
    return await older();
  } catch (e) {
    if (!(e instanceof LegacyPlacesError) || !e.denied) throw e;
    // Both refused. Report the Places API (New) problem, which is the one to fix.
    if (refused) throw refused;
    newApiDeniedUntil = 0;
    return modern();
  }
}

/** For tests: forget that the new API was refused, and the per-minute counts. */
export function resetPlacesFallback() {
  newApiDeniedUntil = 0;
  resetPlacesGuard();
}

/* ---------------- Business discovery (Place ID finder) ---------------- */

const FIND_MASK = "places.id,places.displayName,places.formattedAddress,places.primaryType,places.primaryTypeDisplayName";

/**
 * Up to 5 Google listings for a business name and city (and state, if given), with name, address and category.
 * The older API's Find Place, used only if Google refuses the new one, usually returns 1.
 */
export async function findPlaces(name: string, city: string, state = ""): Promise<PlaceSummary[]> {
  const query = [name, city, state].map((x) => x.trim()).filter(Boolean).join(" ");
  return newOrLegacy(
    async () => (await textSearch(query, FIND_MASK, { pageSize: 5 })).map(summary),
    async () => {
      const j = await legacy<{ status?: string; candidates?: LegacyResult[] }>("findplacefromtext", {
        input: query,
        inputtype: "textquery",
        fields: "place_id,name,formatted_address,types",
      });
      return (j.candidates ?? []).slice(0, 5).map((c) => summary(fromLegacy(c)));
    },
  );
}

/** Name, address and category of one listing, fetched fresh (Google content is not stored). */
export async function placeSummary(placeId: string): Promise<PlaceSummary> {
  return summary(
    await newOrLegacy(
      () => places<RawPlace>(`/places/${encodeURIComponent(placeId)}`, "id,displayName,formattedAddress,primaryType,primaryTypeDisplayName"),
      () => legacyDetails(placeId, "place_id,name,formatted_address,types"),
    ),
  );
}

/** True when Google says the place does not exist (as opposed to a key, quota or network problem). */
export const isNotFound = (e: unknown) =>
  (e instanceof PlacesError && (e.httpStatus === 404 || e.google.status === "NOT_FOUND" || (e.httpStatus === 400 && e.google.status === "INVALID_ARGUMENT" && !e.google.details?.some((d) => d.reason)))) ||
  (e instanceof LegacyPlacesError && (e.status === "NOT_FOUND" || e.status === "INVALID_REQUEST"));

/* ---------------- Profile audit ---------------- */

export type AuditItem = { key: string; label: string; value: string; points: number; max: number; fix?: string };

export type AuditResult = { name: string; score: number; items: AuditItem[]; checklist: Record<string, GoogleVerdict> };

const digits = (s?: string) => (s ?? "").replace(/\D/g, "").slice(-10);

/** This app's verdicts on the checklist items Google can answer. Owner-only items are left out. */
export function auditVerdicts(p: RawPlace, b: Business): Record<string, GoogleVerdict> {
  const out: Record<string, GoogleVerdict> = {
    hours: p.regularOpeningHours ? "yes" : "no",
    photos: (p.photos?.length ?? 0) >= 10 ? "yes" : "no",
    website: p.websiteUri ? "yes" : "no",
  };
  if (!p.nationalPhoneNumber) out.phone = "no";
  else if (digits(b.phone).length === 10) out.phone = digits(b.phone) === digits(p.nationalPhoneNumber) ? "yes" : "attention";
  else out.phone = "partial";
  if (!p.primaryType) out.primary_category = "no";
  else {
    const fits = typeMatchesCategory(p.primaryType, b.category);
    out.primary_category = fits === undefined ? "partial" : fits ? "yes" : "attention";
  }
  return out;
}

export async function profileAudit(placeId: string, b: Business): Promise<AuditResult> {
  const p = await newOrLegacy(
    () =>
      places<RawPlace>(
        `/places/${encodeURIComponent(placeId)}`,
        "id,displayName,rating,userRatingCount,photos,regularOpeningHours,websiteUri,nationalPhoneNumber,primaryType,primaryTypeDisplayName,businessStatus",
      ),
    () => legacyDetails(placeId, "place_id,name,rating,user_ratings_total,photos,opening_hours,website,formatted_phone_number,business_status,types"),
  );
  const who = b.type === "healthcare" ? "patient" : "customer";
  const reviews = p.userRatingCount ?? 0;
  const photos = p.photos?.length ?? 0;
  const tier = (v: number, steps: [number, number][]) => steps.find(([min]) => v >= min)?.[1] ?? 0;
  const verdicts = auditVerdicts(p, b);
  const items: AuditItem[] = [
    { key: "status", label: "Business status", value: p.businessStatus === "OPERATIONAL" ? "Open" : p.businessStatus ? p.businessStatus.replace(/_/g, " ").toLowerCase() : "unknown", max: 10,
      points: p.businessStatus === "OPERATIONAL" ? 10 : 0, fix: "Make sure Google shows the business as open. Correct it in your Business Profile." },
    { key: "rating", label: "Rating", value: p.rating ? `${p.rating.toFixed(1)} of 5` : "no rating yet", max: 15, points: p.rating ? tier(p.rating, [[4.5, 15], [4.0, 10], [3.5, 5]]) : 0,
      fix: "Reply to every review, fix the issues people mention, and ask every " + who + " for honest feedback." },
    { key: "reviews", label: "Number of reviews", value: String(reviews), max: 20, points: tier(reviews, [[100, 20], [50, 15], [20, 10], [5, 5]]),
      fix: `Share your review link or QR code with every ${who} after a visit. Do not filter by rating.` },
    { key: "photos", label: "Photos", value: photos >= 10 ? "10 or more" : String(photos), max: 15, points: tier(photos, [[10, 15], [5, 10], [1, 5]]),
      fix: "Add recent photos of the entrance, inside, team and services." },
    { key: "hours", label: "Opening hours", value: p.regularOpeningHours ? "listed" : "missing", max: 15, points: p.regularOpeningHours ? 15 : 0, fix: "Add your regular opening hours and keep holiday hours up to date." },
    { key: "website", label: "Website", value: p.websiteUri ? "listed" : "missing", max: 10, points: p.websiteUri ? 10 : 0, fix: "Add your website to the profile." },
    { key: "phone", label: "Phone", value: p.nationalPhoneNumber ? (verdicts.phone === "attention" ? "listed, different from your Settings" : "listed") : "missing", max: 10, points: p.nationalPhoneNumber ? 10 : 0,
      fix: verdicts.phone === "attention" ? "Make the phone number on Google and in your Settings the same." : "Add a phone number that someone answers." },
    { key: "category", label: "Primary category", value: (p.primaryTypeDisplayName?.text ?? p.primaryType ?? "missing") + (verdicts.primary_category === "attention" ? " (does not fit the category you chose)" : ""), max: 5, points: p.primaryType ? 5 : 0,
      fix: verdicts.primary_category === "attention" ? "Check that Google's primary category names your main service, or change the category in Settings." : "Choose the primary category that names your main service." },
  ];
  for (const i of items) if (i.points === i.max && !(i.key === "phone" && verdicts.phone === "attention") && !(i.key === "category" && verdicts.primary_category === "attention")) delete i.fix;
  return { name: p.displayName?.text ?? "Your business", score: items.reduce((s, i) => s + i.points, 0), items, checklist: verdicts };
}

/* ---------------- Keyword research ---------------- */

// Website, phone and hours are in the same Text Search price tier as rating and review count, so they add no cost.
const COMPETITOR_MASK =
  "places.id,places.displayName,places.rating,places.userRatingCount,places.photos,places.primaryType,places.primaryTypeDisplayName,places.websiteUri,places.nationalPhoneNumber,places.regularOpeningHours";

const OWN_FIELDS = "id,displayName,rating,userRatingCount,photos,primaryType,primaryTypeDisplayName,websiteUri,nationalPhoneNumber,regularOpeningHours";

/** One keyword as the page shows it right after a check. The businesses are Google content: for this view only, never stored. */
export type KeywordView = KeywordResult & {
  /** When Google was asked. */
  readAt: string;
  /** The first 10 results, in Google's order. The owner is among them when in the top 10. */
  list: PlaceSummary[];
  you: PlaceSummary;
  /** The main Google category most of the others share. */
  commonType?: { label: string; count: number; of: number };
};

/**
 * Searches Google for each phrase in the owner's city and finds exactly this Place ID in the first 20 results. One Text
 * Search per phrase, and one Place Details read when the owner is in none of them. A phrase Google did not answer is
 * returned in `failed`, never as "not found". Throws Google's error when none could be searched.
 */
export async function keywordRanks(placeId: string, city: string, phrases: string[]): Promise<{ views: KeywordView[]; failed: string[]; metrics: CompetitorMetric[]; compared: number; repeated: number }> {
  const found: { phrase: string; raw: RawPlace[] }[] = [], failed: string[] = [];
  let error: unknown;
  for (let i = 0; i < phrases.length; i += 4) {
    await Promise.all(phrases.slice(i, i + 4).map(async (phrase) => {
      const query = searchFor(phrase, city);
      try {
        const raw = await newOrLegacy(
          () => textSearch(query, COMPETITOR_MASK, { pageSize: DEPTH, languageCode: GRID_LANGUAGE, regionCode: GRID_REGION }),
          () => legacyTextSearch(query),
        );
        found.push({ phrase, raw: raw.slice(0, DEPTH) });
      } catch (e) {
        error ??= e;
        failed.push(phrase);
      }
    }));
    // Google's quota ran out: more searches would only fail the same way.
    if (error instanceof PlacesError && error.quota) { failed.push(...phrases.slice(i + 4)); break; }
  }
  if (!found.length) throw error ?? new Error("Google did not answer. Try again.");
  const mine = found.flatMap((f) => f.raw).find((p) => p.id === placeId)
    ?? await newOrLegacy(() => places<RawPlace>(`/places/${encodeURIComponent(placeId)}`, OWN_FIELDS), () => legacyDetails(placeId, "place_id,name,rating,user_ratings_total,photos,types,website,formatted_phone_number,opening_hours"));
  const views = phrases.flatMap((phrase): KeywordView[] => {
    const raw = found.find((f) => f.phrase === phrase)?.raw;
    if (!raw) return [];
    const at = raw.findIndex((p) => p.id === placeId), top = raw.slice(0, TOP), others = top.filter((p) => p.id !== placeId);
    const typed = others.filter((p) => p.primaryType), count = new Map<string, number>();
    for (const p of typed) count.set(p.primaryType!, (count.get(p.primaryType!) ?? 0) + 1);
    const common = [...count].sort((x, y) => y[1] - x[1])[0];
    return [{
      readAt: new Date().toISOString(), phrase, position: at >= 0 ? at + 1 : null, compared: others.length,
      metrics: metricsForHistory(analyseCompetitors(comparable(mine), others.map(comparable))), returned: raw.length,
      // Only the businesses shown above the owner say something about why the owner is not higher.
      ...(at > 0 && at < TOP ? { above: metricsForHistory(analyseCompetitors(comparable(mine), raw.slice(0, at).map(comparable))) } : {}),
      ...(mine.primaryType && typed.length ? { category: { same: count.get(mine.primaryType) ?? 0, of: typed.length } } : {}),
      list: top.map(summary), you: summary(mine),
      ...(common ? { commonType: { label: typed.find((p) => p.primaryType === common[0])!.primaryTypeDisplayName?.text ?? common[0].replace(/_/g, " "), count: common[1], of: typed.length } } : {}),
    }];
  });
  // Every business met in any of the searches, counted once.
  const all = new Map(found.flatMap((f) => f.raw.slice(0, TOP)).filter((p) => p.id !== placeId).map((p) => [p.id, p]));
  const above = new Map<string, number>();
  for (const v of views) for (const p of rivalsAbove(v)) above.set(p.id, (above.get(p.id) ?? 0) + 1);
  return { views, failed, repeated: [...above.values()].filter((n) => n > 1).length, metrics: metricsForHistory(analyseCompetitors(comparable(mine), [...all.values()].map(comparable))), compared: all.size };
}

/* ---------------- Visibility grid ---------------- */

/*
 * The grid uses Places API (New) only, never the older API: the two order results differently, so a scan answered by
 * one cannot be compared with a scan answered by the other. If Google refuses the new API, the scan fails with the
 * setting to fix. (The older API would also cost money for every point; an IDs-only search of the new one is free.)
 */

/**
 * The public map position of exactly this listing, or null when Google has none or it is a service-area business
 * without a public address. `publicAddress`: the Business Profile already says there is one, so that field, which
 * costs more, is not asked for.
 */
export async function listingPoint(placeId: string, publicAddress = false): Promise<LatLng | null> {
  const p = await places<RawPlace & { pureServiceAreaBusiness?: boolean }>(`/places/${encodeURIComponent(placeId)}`, publicAddress ? "id,location" : "id,location,pureServiceAreaBusiness");
  const at = p.location && { lat: p.location.latitude, lng: p.location.longitude };
  return !p.pureServiceAreaBusiness && validPoint(at) ? at : null;
}

/** Our own short label for a failed point or scan. */
export function placesFailure(e: unknown): NonNullable<GridPoint["error"]> {
  if (e instanceof PlacesError) return e.quota ? "quota" : e.httpStatus >= 400 && e.httpStatus < 500 ? "refused" : "unavailable";
  return e instanceof Error && /in time/.test(e.message) ? "timeout" : "unavailable";
}

export type GridResult = { points: GridPoint[]; ranks: (number | null)[]; leaders: GridLeader[]; failed: number };

/**
 * Searches for the keyword at each of the 25 grid points and records where exactly this Place ID is in the returned
 * list: an estimate of local visibility, not a Google Maps ranking. A point Google did not answer is marked failed,
 * never "not found". When Google's quota runs out part-way, no more searches are sent: what was measured is kept and the
 * rest is marked failed. Nothing is retried. Throws Google's error when no point could be measured, and PlacesBusy,
 * with nothing sent, when the 25 searches do not fit in the app's shared per-minute count.
 */
export async function scanGrid(placeId: string, keyword: string, centre: LatLng): Promise<GridResult> {
  const cells = gridPoints(centre);
  const radius = Math.round(gridSpacingKm() * 1000);
  // All 25 are counted together, so the guard can refuse a scan but never cut one short.
  await reservePlaces("search", cells.length);
  const points: GridPoint[] = [];
  const lists: string[][] = [];
  // Five points at a time, so a scan does not send 25 requests to Google at once.
  for (let i = 0; i < cells.length; i += 5) {
    const errors: unknown[] = [];
    const batch = await Promise.all(cells.slice(i, i + 5).map(async ({ lat, lng }): Promise<GridPoint> => {
      const at = () => new Date().toISOString();
      try {
        // IDs only: the one Text Search field mask that is free. Adding any other field makes every point paid.
        const found = await textSearch(keyword, "places.id", {
          pageSize: 20,
          languageCode: GRID_LANGUAGE,
          regionCode: GRID_REGION,
          includePureServiceAreaBusinesses: true,
          locationBias: { circle: { center: { latitude: lat, longitude: lng }, radius } },
        }, true);
        const ids = found.map((x) => x.id);
        lists.push(ids);
        const index = ids.indexOf(placeId);
        return { status: index >= 0 ? "found" : "not_found", ...(index >= 0 ? { rank: index + 1 } : {}), count: ids.length, at: at(), lat, lng };
      } catch (e) {
        errors.push(e);
        return { status: "failed", error: placesFailure(e), at: at(), lat, lng };
      }
    }));
    // Nothing worked in the first five (a wrong key, no quota): the other 20 would fail the same way.
    if (i === 0 && errors.length === batch.length) throw errors[0];
    points.push(...batch);
    if (errors.some((e) => e instanceof PlacesError && e.quota)) {
      const at = new Date().toISOString();
      points.push(...cells.slice(i + 5).map(({ lat, lng }): GridPoint => ({ status: "failed", error: "quota", at, lat, lng })));
      break;
    }
  }
  return { points, ranks: points.map((p) => p.rank ?? null), leaders: gridLeaders(lists, placeId), failed: points.filter((p) => p.status === "failed").length };
}

/**
 * One business name, for the competitor list: Place Details (New) with only the name asked for, and never the older
 * API. null: Google has no such place any more, or no name for it. See competitor-names.ts for limits and caching.
 */
export async function placeName(id: string): Promise<string | null> {
  try {
    return (await places<RawPlace>(`/places/${encodeURIComponent(id)}`, "displayName")).displayName?.text || null;
  } catch (e) {
    if (isNotFound(e)) return null;
    throw e;
  }
}

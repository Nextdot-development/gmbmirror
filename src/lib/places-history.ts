import "server-only";
import { db, type Scope } from "./store";
import { dropExpiredCoordinates } from "./grid";
import { historyFor, reportsWithoutCompetitorMovement, tagHistory, withoutCompetitorHistory } from "./listing-history";
import type { AuditRecord, CompetitorSnapshot, GridScan, LatLng, MonthlyReport, PlacesHistory, ScanReading } from "./types";

/**
 * Every write to a location's listing history (profile audits, competitor comparisons, grid scans). These checks wait
 * seconds for Google, so two often finish together. Each function adds its own entry to the history as it is at that
 * moment, in one atomic step; nothing here may write back a copy read earlier.
 */

/** Adds an audit. Returns the score of the previous audit of the same listing, if any. */
export async function recordAudit(scope: Scope, audit: AuditRecord & { placeId: string }): Promise<number | undefined> {
  let previous: number | undefined;
  await db.updatePlaces(scope, (h) => {
    previous = historyFor(h, audit.placeId).profileScores[0]?.score;
    return { ...h, profileScores: [audit, ...h.profileScores].slice(0, 30) };
  });
  return previous;
}

export const recordComparison = (scope: Scope, snapshot: CompetitorSnapshot) =>
  db.updatePlaces(scope, (h) => ({ ...h, competitors: [snapshot, ...(h.competitors ?? [])].slice(0, 20) }));

/** Saves Claude's explanation with the comparison it was written for, if that comparison still exists. */
export const recordExplanation = (scope: Scope, snap: Pick<CompetitorSnapshot, "at" | "query">, explanation: string) =>
  db.updatePlaces(scope, (h) =>
    h.competitors?.some((c) => c.at === snap.at && c.query === snap.query)
      ? { ...h, competitors: h.competitors.map((c) => (c.at === snap.at && c.query === snap.query ? { ...c, explanation } : c)) }
      : undefined);

export const recordScan = (scope: Scope, scan: GridScan) =>
  db.updatePlaces(scope, (h) => {
    const scans = [scan, ...h.scans].slice(0, 30);
    return { ...h, scans: dropExpiredCoordinates(scans) ?? scans };
  });

/** Saves Claude's reading with the scan it was written for, if that scan still exists. */
export const recordReading = (scope: Scope, scanId: string, reading: ScanReading) =>
  db.updatePlaces(scope, (h) =>
    h.scans.some((s) => s.id === scanId) ? { ...h, scans: h.scans.map((s) => (s.id === scanId ? { ...s, reading } : s)) } : undefined);

/** Before the listing changes from `oldId`: earlier entries are labelled as measured for it. */
export const relabelHistory = (scope: Scope, oldId: string) => db.updatePlaces(scope, (h) => tagHistory(h, oldId));

/** The position the owner confirmed for this listing (used only when Google shows no public position). */
export const recordOwnCentre = (scope: Scope, placeId: string, point: LatLng) =>
  db.updatePlaces(scope, (h) => ({ ...h, ownCentre: { lat: point.lat, lng: point.lng, placeId, at: new Date().toISOString() } }));

/**
 * The daily clean-up of stored listing data, for every location of these users: deletes Google-derived coordinates that
 * have reached Google's storage limit, and competitor counts that earlier versions stored in scans and reports.
 */
export async function cleanStoredHistory(userIds: string[], now = Date.now()): Promise<void> {
  const clean = (h: PlacesHistory): PlacesHistory | undefined => {
    const kept = withoutCompetitorHistory(h), scans = dropExpiredCoordinates(kept.scans ?? [], now);
    return scans ? { ...kept, scans } : kept === h ? undefined : kept;
  };
  const cleanReports = (list: MonthlyReport[]) => {
    const kept = reportsWithoutCompetitorMovement(list);
    return kept === list ? undefined : kept;
  };
  for (const userId of userIds) {
    for (const loc of (await db.getLocations(userId)).ids) {
      const scope = { userId, loc };
      // Read as stored (not through getPlaces, which already leaves the old counts out); written only when needed.
      if (clean(await db.getLocal(scope, "places", NONE))) await db.updateLocal(scope, "places", NONE, clean);
      if (cleanReports(await db.getLocal(scope, "reports", []))) await db.updateLocal(scope, "reports", [], cleanReports);
    }
  }
}
const NONE: PlacesHistory = { profileScores: [], scans: [] };

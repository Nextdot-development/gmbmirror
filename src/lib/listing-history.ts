import { storedLeaders } from "./grid";
import type { CompetitorSnapshot, GridScan, MonthlyReport, PlacesHistory } from "./types";

/**
 * Audit, rank-grid and competitor history belongs to the Google listing it was measured for.
 * Entries record that listing's Place ID. Entries saved before this existed carry none; they are labelled with
 * the old listing at the moment the listing is changed (tagHistory), so until a change they belong to the
 * current listing, and after it they never count for the new one.
 */

type Entry = { placeId?: string };
const mine = (placeId?: string) => (e: Entry) => (e.placeId ? e.placeId === placeId : true);

/**
 * The history measured for this listing only. With `competitorQuery` (researchQuery), keyword
 * research for another city, and the category comparisons of earlier versions, are left out too.
 */
export function historyFor(h: PlacesHistory, placeId?: string, competitorQuery?: string): PlacesHistory {
  const keep = mine(placeId);
  const sameSearch = (c: { query: string }) => competitorQuery === undefined || c.query === competitorQuery;
  return { profileScores: h.profileScores.filter(keep), scans: h.scans.filter(keep), competitors: (h.competitors ?? []).filter((c) => keep(c) && sameSearch(c)) };
}

/** How much history from other listings is kept (shown, never mixed in). */
export function otherListings(h: PlacesHistory, placeId?: string) {
  const other = (e: Entry) => !mine(placeId)(e);
  return { audits: h.profileScores.filter(other).length, scans: h.scans.filter(other).length, competitors: (h.competitors ?? []).filter(other).length };
}

/** Before the listing changes from `oldId`: label every untagged entry as measured for `oldId`. Nothing is removed. */
export function tagHistory(h: PlacesHistory, oldId: string): PlacesHistory {
  const tag = <T extends Entry>(e: T): T => (e.placeId ? e : { ...e, placeId: oldId });
  return { ...h, profileScores: h.profileScores.map(tag), scans: h.scans.map(tag), competitors: h.competitors?.map(tag) };
}

/* ---------------- no competitor history ---------------- */

/**
 * The history without competitor counts and positions: no history of them is kept. Scans keep place IDs only, and of
 * the comparisons only the latest per listing and search keeps its counts (older ones keep the owner's own position).
 * A reading Claude wrote when it was still told competitor counts may repeat them, so it goes too; the owner can ask
 * for a new one. Applied to everything read and written (store.ts), and to what is stored by the daily clean-up.
 * Returns the same object when there is nothing to remove.
 */
export function withoutCompetitorHistory(h: PlacesHistory): PlacesHistory {
  let changed = false;
  const scans = (h.scans ?? []).map((s): GridScan => {
    if (!s.leaders?.some((l) => Object.keys(l).length > 1)) return s;
    changed = true;
    const { reading: _, ...rest } = s;
    return { ...rest, leaders: storedLeaders(s.leaders) };
  });
  const seen = new Set<string>();
  const competitors = h.competitors?.map((c): CompetitorSnapshot => {
    const key = `${c.placeId ?? ""}|${c.query}`, latest = !seen.has(key);
    seen.add(key);
    if (latest || (!c.metrics.length && !c.explanation && !c.plan && !c.keywords?.some((k) => k.metrics.length || k.category || k.above) && c.repeated === undefined)) return c;
    changed = true;
    const { explanation: _, plan: _p, repeated: _r, ...rest } = c;
    return { ...rest, metrics: [], ...(c.keywords ? { keywords: c.keywords.map(({ phrase, position, compared, returned }) => ({ phrase, position, compared, metrics: [], ...(returned === undefined ? {} : { returned }) })) } : {}) };
  });
  return changed ? { ...h, scans, ...(competitors ? { competitors } : {}) } : h;
}

const MOVEMENT_LINE = /^".*" competitors since the scan before: /;

/**
 * Saved reports without the line that counted how competitors moved. In a report that had it, sentences of Claude's
 * summary about competitors go too, since they may repeat it. Returns the same list when there is nothing to remove.
 */
export function reportsWithoutCompetitorMovement(list: MonthlyReport[]): MonthlyReport[] {
  let changed = false;
  const out = list.map((r) => {
    if (!r.sections.some((s) => s.lines.some((l) => MOVEMENT_LINE.test(l)))) return r;
    changed = true;
    const summary = r.summary?.split(/(?<=[.!?])\s+/).filter((x) => !/competitor|rival/i.test(x)).join(" ");
    return { ...r, sections: r.sections.map((s) => ({ ...s, lines: s.lines.filter((l) => !MOVEMENT_LINE.test(l)) })), ...(r.summary === undefined ? {} : { summary }) };
  });
  return changed ? out : list;
}

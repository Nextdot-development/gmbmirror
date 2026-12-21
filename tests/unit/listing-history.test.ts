import { test } from "node:test";
import assert from "node:assert/strict";
import { historyFor, otherListings, reportsWithoutCompetitorMovement, tagHistory, withoutCompetitorHistory } from "@/lib/listing-history";
import type { MonthlyReport, PlacesHistory } from "@/lib/types";

const audit = (score: number, placeId?: string) => ({ score, at: `2026-11-${10 + score % 9}T00:00:00Z`, ...(placeId ? { placeId } : {}) });
const scan = (id: string, placeId?: string) => ({ id, keyword: "k", radiusKm: 1, ranks: [1], at: "2026-11-10T00:00:00Z", ...(placeId ? { placeId } : {}) });

test("untagged history (saved before tagging) belongs to the current listing until the listing changes", () => {
  const h: PlacesHistory = { profileScores: [audit(50), audit(60)], scans: [scan("s1")] };
  assert.equal(historyFor(h, "A").profileScores.length, 2);
  assert.deepEqual(otherListings(h, "A"), { audits: 0, scans: 0, competitors: 0 });
});

test("changing the listing labels old history with the old listing: kept, never shown as the new one's", () => {
  const tagged = tagHistory({ profileScores: [audit(50), audit(60, "A")], scans: [scan("s1")], competitors: [{ at: "x", query: "q", position: 1, compared: 9, metrics: [] }] }, "A");
  assert.ok(tagged.profileScores.every((a) => a.placeId === "A"));
  assert.equal(tagged.scans[0].placeId, "A");
  assert.equal(tagged.competitors?.[0].placeId, "A");
  const forB = historyFor(tagged, "B");
  assert.deepEqual([forB.profileScores.length, forB.scans.length, forB.competitors?.length], [0, 0, 0]);
  assert.deepEqual(otherListings(tagged, "B"), { audits: 2, scans: 1, competitors: 1 });
  // Switching back shows A's history again; nothing was removed.
  assert.equal(historyFor({ ...tagged, profileScores: [audit(70, "B"), ...tagged.profileScores] }, "A").profileScores.length, 2);
});

test("tagging never relabels entries that already name their listing", () => {
  const h = tagHistory({ profileScores: [audit(40, "B"), audit(50)], scans: [] }, "A");
  assert.deepEqual(h.profileScores.map((a) => a.placeId), ["B", "A"]);
});

test("competitor counts saved by earlier versions are left out, and everything else stays", () => {
  const ranks = Array(25).fill(4), reading = { at: "", headline: "h", meaning: "Competitor A is at 23 points", actions: [], phrases: [] };
  const comparison = (at: string, query: string, placeId = "P1") => ({ at, query, placeId, position: 3, compared: 9, metrics: [{ metric: "Reviews" as never, known: 9, ahead: 7, behind: 2 }], explanation: "7 are ahead" });
  const old = {
    profileScores: [{ at: "a", score: 70 }], ownCentre: { lat: 1, lng: 2, placeId: "P1", at: "" },
    scans: [
      { id: "s1", keyword: "k", ranks, at: "t", reading, leaders: [{ id: "B", top3: 23, found: 25, avg: 2.2 }, { id: "A", top3: 1, found: 5, avg: 6 }] },
      { id: "s2", keyword: "k", ranks, at: "t", reading, leaders: [{ id: "A" }] },
    ],
    competitors: [comparison("3", "q"), comparison("2", "q"), comparison("1", "other"), comparison("0", "q", "P2")],
  } as unknown as PlacesHistory;
  const now = withoutCompetitorHistory(old);
  assert.deepEqual(now.scans, [{ id: "s1", keyword: "k", ranks, at: "t", leaders: [{ id: "A" }, { id: "B" }] }, old.scans[1]]);
  assert.deepEqual(now.competitors!.map((c) => [c.at, c.position, c.metrics.length, Boolean(c.explanation)]), [["3", 3, 1, true], ["2", 3, 0, false], ["1", 3, 1, true], ["0", 3, 1, true]]);
  assert.deepEqual([now.profileScores, now.ownCentre], [old.profileScores, old.ownCentre]);
  assert.equal(withoutCompetitorHistory(now), now, "nothing left to remove");
});

test("saved reports lose only the line about competitor movement and what the summary said of it", () => {
  const rep = (lines: string[], summary?: string) => ({ id: "r", month: "2026-11", generatedAt: "", trigger: "owner", partial: false, business: "b", location: "l", sections: [{ title: "Local visibility (estimate)", available: true, lines }], ...(summary ? { summary } : {}) }) as MonthlyReport;
  const own = '"dentist" (within 3 km): in the Google Places results at 20 of 25 points.', other = rep([own], "Competitors are ahead on reviews.");
  const out = reportsWithoutCompetitorMovement([rep([own, '"dentist" competitors since the scan before: 2 gained top-3 points, 1 lost them, 1 new among the leading 5.'], "You were seen at 20 points. Two competitors gained points. Reply to reviews."), other]);
  assert.deepEqual([out[0].sections[0].lines, out[0].summary, out[1]], [[own], "You were seen at 20 points. Reply to reviews.", other]);
  assert.equal(reportsWithoutCompetitorMovement(out), out);
});

test("older keyword checks keep only the owner's own positions", () => {
  const m = [{ metric: "reviews" as const, known: 9, ahead: 7, behind: 2 }];
  const one = (at: string) => ({ at, query: "q", placeId: "P1", position: 3, compared: 9, metrics: m, plan: { at, headline: "h", summary: "s", actions: [], keywords: [] }, keywords: [{ phrase: "spine surgeon", position: 3, compared: 9, metrics: m, category: { same: 2, of: 9 } }] });
  const now = withoutCompetitorHistory({ profileScores: [], scans: [], competitors: [one("2"), one("1")] } as PlacesHistory);
  assert.deepEqual(now.competitors![0], one("2"), "the latest stays whole");
  assert.deepEqual(now.competitors![1], { at: "1", query: "q", placeId: "P1", position: 3, compared: 9, metrics: [], keywords: [{ phrase: "spine surgeon", position: 3, compared: 9, metrics: [] }] });
  assert.equal(withoutCompetitorHistory(now), now);
});

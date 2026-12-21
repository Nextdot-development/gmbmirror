import { before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// Listing history writes against a demo store in a temporary folder (the project's .data is never touched).
process.chdir(mkdtempSync(path.join(os.tmpdir(), "gmb-unit-")));
process.env.APP_MODE = "demo";
process.env.SESSION_SECRET = "s".repeat(40);

let db: typeof import("@/lib/store").db;
let h: typeof import("@/lib/places-history");
before(async () => {
  db = (await import("@/lib/store")).db;
  h = await import("@/lib/places-history");
});

const A = "ChIJlistingA01";
const at = (n: number) => new Date(Date.parse("2026-12-01T00:00:00Z") + n * 1000).toISOString();
const scan = (n: number) => ({ id: `s${n}`, keyword: "k", size: 5 as const, maxKm: 3, source: "places_new" as const, ranks: Array(25).fill(1), at: at(n), placeId: A });
const audit = (n: number) => ({ score: n, at: at(n), placeId: A });
const comparison = (n: number) => ({ at: at(n), query: `q${n}`, position: 1, compared: 9, metrics: [], placeId: A });

test("the bug: writing back a copy read before the scan finished deletes the scan", async () => {
  const s = { userId: "race-old", loc: "main" };
  const copy = await db.getPlaces(s); // an audit starts and reads the history
  await h.recordScan(s, scan(1)); // meanwhile a scan finishes
  await db.saveLocal(s, "places", { ...copy, profileScores: [audit(50)] }); // what the audit used to do
  assert.equal((await db.getPlaces(s)).scans.length, 0, "reproduces the loss");
});

const plan = { at: "x", headline: "h", summary: "s", actions: [], keywords: [] };

test("audit, comparison, plan and listing change all keep a scan saved while they were running", async () => {
  const s = { userId: "race-new", loc: "main" };
  await h.recordComparison(s, comparison(1));
  const copy = await db.getPlaces(s);
  assert.equal(copy.scans.length, 0);
  await h.recordScan(s, scan(1));
  assert.equal(await h.recordAudit(s, audit(50)), undefined);
  assert.equal(await h.recordAudit(s, audit(60)), 50, "the previous score is read in the same step");
  await h.recordComparison(s, comparison(2));
  await h.recordPlan(s, comparison(1), plan);
  await h.relabelHistory(s, A);
  const now = await db.getPlaces(s);
  assert.deepEqual([now.scans.map((x) => x.id), now.profileScores.map((x) => x.score), now.competitors!.map((c) => c.plan?.headline)], [["s1"], [60, 50], [undefined, "h"]]);
});

test("all of them at once, many times: nothing is lost", async () => {
  const s = { userId: "race-many", loc: "main" };
  await Promise.all(Array.from({ length: 10 }, (_, n) => [h.recordScan(s, scan(n)), h.recordAudit(s, audit(n)), h.recordComparison(s, comparison(n)), h.recordOwnCentre(s, A, { lat: 18.5204, lng: 73.8567 })]).flat());
  const now = await db.getPlaces(s);
  assert.deepEqual([now.scans.length, now.profileScores.length, now.competitors!.length, now.ownCentre!.placeId], [10, 10, 10, A]);
});

test("a plan for a comparison that is gone changes nothing", async () => {
  const s = { userId: "race-gone", loc: "main" };
  await h.recordScan(s, scan(1));
  await h.recordPlan(s, comparison(9), plan);
  assert.deepEqual((await db.getPlaces(s)).competitors, undefined);
});

test("the daily clean-up removes Google's coordinates after 29 days in every location, and nothing else", async () => {
  const u = "expiry", centre = { lat: 18.5204, lng: 73.8567 };
  await db.updateLocations(u, (i) => ({ ...i, ids: [...i.ids, "b2"] }));
  const full = { ...scan(1), centre, centreSource: "listing" as const, points: Array.from({ length: 25 }, () => ({ status: "found" as const, rank: 1, count: 20, at: at(1), ...centre })) };
  for (const loc of ["main", "b2"]) await h.recordScan({ userId: u, loc }, full);
  await h.recordScan({ userId: u, loc: "b2" }, { ...full, id: "own", centreSource: "owner" });
  const day = (n: number) => Date.parse(full.at) + n * 86_400_000;
  // recordScan itself also removes expired ones, judged by the real clock; these are new enough only before that.
  if (Date.now() < day(29)) {
    await h.cleanStoredHistory([u], day(28));
    assert.deepEqual((await db.getPlaces({ userId: u, loc: "main" })).scans[0].centre, centre);
  }
  await h.cleanStoredHistory([u], day(29));
  for (const loc of ["main", "b2"]) {
    const s = (await db.getPlaces({ userId: u, loc })).scans.find((x) => x.id === "s1")!;
    assert.equal(s.centre, undefined);
    assert.ok(s.points!.every((p) => p.lat === undefined && p.rank === 1 && p.count === 20));
  }
  assert.deepEqual((await db.getPlaces({ userId: u, loc: "b2" })).scans.find((x) => x.id === "own")!.centre, centre, "the owner's own point stays");
});

test("Claude's reading is saved with its own scan only, and a deleted scan is not brought back", async () => {
  const s = { userId: "reading", loc: "main" };
  await h.recordScan(s, scan(1));
  await h.recordScan(s, scan(2));
  const reading = { at: at(3), headline: "h", meaning: "m", actions: [], phrases: [] };
  await h.recordReading(s, "s1", reading);
  await h.recordReading(s, "gone", reading);
  assert.deepEqual((await db.getPlaces(s)).scans.map((x) => [x.id, Boolean(x.reading)]), [["s2", false], ["s1", true]]);
});

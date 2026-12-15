import { test } from "node:test";
import assert from "node:assert/strict";
import { averagePosition, conclusive, distanceKm, dropExpiredCoordinates, failedCount, foundCount, GRID_MAX_KM, gridLeaders, gridOffsets, gridPoints, gridPointsPerDay, gridSize, leaderMovement, measuredCount, notFoundCount, overlap, parsePoint, pointsUsed, previousOf, sameSeries, scanRequests, top3Count, validPoint } from "@/lib/grid";
import type { GridPoint, GridScan } from "@/lib/types";

const scan = (over: Partial<GridScan>): GridScan => ({ id: "s", keyword: "skin clinic", radiusKm: 3, ranks: Array(9).fill(5), at: "2026-11-20T10:00:00Z", ...over });
const PUNE = { lat: 18.5204, lng: 73.8567 };
/** A scan as it is saved now. `points`: a position, null (not found) or "x" (the request failed) at each point. */
const modern = (points: (number | null | "x")[], over: Partial<GridScan> = {}): GridScan => ({
  id: "m", keyword: "skin clinic", size: 5, maxKm: 3, at: "2026-11-20T10:00:00Z", source: "places_new", language: "en", region: "IN", centreSource: "listing", centre: PUNE,
  ranks: points.map((p) => (typeof p === "number" ? p : null)),
  points: points.map((p): GridPoint => ({ status: p === "x" ? "failed" : p === null ? "not_found" : "found", ...(typeof p === "number" ? { rank: p } : {}), ...(p === "x" ? { error: "quota" } : { count: 20 }), at: "2026-11-20T10:00:00Z", ...PUNE })),
  ...over,
});
const all = (p: number | null | "x") => Array<number | null | "x">(25).fill(p);

test("grid: all 25 points are within 3 km of the centre, at every latitude, and the corners come close to it", () => {
  for (const centre of [PUNE, { lat: 8.0883, lng: 77.5385 }, { lat: 34.0837, lng: 74.7973 }, { lat: 28.6139, lng: 77.209 }, { lat: 0.5, lng: 179.999 }, { lat: -45, lng: -179.999 }, { lat: 70, lng: 25 }]) {
    const pts = gridPoints(centre);
    assert.equal(pts.length, 25);
    assert.equal(new Set(pts.map((p) => `${p.lat},${p.lng}`)).size, 25, "25 different places");
    const far = pts.map((p) => distanceKm(centre, p));
    assert.ok(Math.max(...far) <= GRID_MAX_KM, `farthest ${Math.max(...far)} km at latitude ${centre.lat}`);
    assert.ok(Math.max(...far) > GRID_MAX_KM * 0.97, "the radius is really used");
    assert.ok(far[12] < 0.001, "the middle point is the business");
  }
});

test("grid: the same centre always gives exactly the same points, in the same order", () => {
  assert.deepEqual(gridPoints(PUNE), gridPoints({ ...PUNE }));
  const pts = gridPoints(PUNE);
  assert.ok(pts[0].lat > PUNE.lat && pts[0].lng < PUNE.lng, "starts in the north-west");
  assert.ok(pts[24].lat < PUNE.lat && pts[24].lng > PUNE.lng, "ends in the south-east");
  assert.notDeepEqual(gridPoints({ lat: 18.53, lng: 73.8567 }), pts);
});

test("owner's coordinates: only exact positions in India are taken; unclear ones are refused, never corrected", () => {
  assert.deepEqual(parsePoint(" 18.5204, 73.8567 "), { point: PUNE });
  assert.deepEqual(parsePoint("(18.5204,73.8567)"), { point: PUNE });
  for (const [text, why] of [["73.8567, 18.5204", /swapped/], ["18.5, 73.8", /rough/], ["Pune", /separated by a comma/], ["", /separated by a comma/], ["0.0000, 0.0000", /outside India/], ["51.5072, -0.1276", /outside India/], ["18.5204", /comma/]] as const) {
    const r = parsePoint(text);
    assert.ok("error" in r && why.test(r.error), text);
  }
  assert.ok(!validPoint({ lat: 0, lng: 0 }) && !validPoint({ lat: NaN, lng: 1 }) && !validPoint(undefined) && !validPoint({ lat: 89, lng: 1 }));
});

test("grid results: found, not found and failed are counted apart", () => {
  const s = modern([1, 3, 12, null, "x", ...Array(20).fill(2)]);
  assert.deepEqual([foundCount(s), notFoundCount(s), failedCount(s), measuredCount(s), top3Count(s)], [23, 1, 1, 24, 22]);
  assert.equal(averagePosition(modern(all(null))), null, "not found has no position, not even 21");
  assert.ok(conclusive(s));
  assert.ok(!conclusive(modern([...Array(13).fill("x"), ...Array(12).fill(1)])), "fewer than half measured");
  // Scans saved before points existed: null always meant Google answered.
  assert.deepEqual([notFoundCount(scan({ ranks: [1, null] })), failedCount(scan({ ranks: [1, null] }))], [1, 0]);
});

test("grid comparison: only where both scans were measured, so a failed request is not a loss", () => {
  const before = modern(all(2)), now = modern(["x", "x", null, ...Array(22).fill(1)]);
  const both = overlap(now, before);
  assert.deepEqual([both.points, top3Count(both.now), top3Count(both.before)], [23, 22, 23]);
});

test("grid comparison: never between different APIs, unknown APIs, languages, areas or centres", () => {
  const a = modern(all(1));
  assert.ok(sameSeries(a, modern(all(5), { keyword: " Skin Clinic " })));
  assert.ok(!sameSeries(a, modern(all(5), { source: "places_legacy" as never })), "another API");
  assert.ok(!sameSeries(a, modern(all(5), { source: undefined })), "API not recorded");
  assert.ok(!sameSeries(scan({}), scan({ id: "t" })), "two old scans: neither says which API answered");
  assert.ok(!sameSeries(a, scan({ size: 5, ranks: Array(25).fill(1) })), "3 km between points is not within 3 km");
  assert.ok(!sameSeries(a, modern(all(5), { language: "hi" })) && !sameSeries(a, modern(all(5), { region: "US" })) && !sameSeries(a, modern(all(5), { maxKm: 2 })));
  assert.ok(!sameSeries(a, modern(all(5), { centre: { lat: 18.54, lng: 73.8567 } })), "the centre moved 2 km");
  assert.ok(sameSeries(a, modern(all(5), { centre: { lat: 18.521, lng: 73.8567 }, centreSource: "gbp" })), "70 m is the same place");
  assert.ok(sameSeries(a, modern(all(5), { centre: undefined })) && !sameSeries(a, modern(all(5), { centre: undefined, centreSource: "owner" })), "coordinates already deleted");
});

test("Google's coordinates are removed before 30 days; positions, counts and the owner's own point stay", () => {
  const now = Date.parse("2026-12-20T10:00:01Z"); // 30 days after the scans
  const old = modern(all(4)), own = modern(all(4), { id: "own", centreSource: "owner" }), fresh = modern(all(4), { id: "new", at: "2026-12-10T10:00:00Z" });
  const out = dropExpiredCoordinates([fresh, own, old], now)!;
  assert.ok(out[0] === fresh && out[1] === own);
  assert.equal(out[2].centre, undefined);
  assert.ok(out[2].points!.every((p) => p.lat === undefined && p.lng === undefined && p.rank === 4 && p.count === 20));
  assert.deepEqual(out[2].ranks, old.ranks);
  assert.equal(dropExpiredCoordinates(out, now), undefined, "nothing left to remove");
  assert.ok(dropExpiredCoordinates([old], Date.parse("2026-12-19T10:00:00Z")), "already removed on day 29");
});

test("grid: 3x3 and 5x5 points run row by row from the north-west with the business in the centre", () => {
  const three = gridOffsets(3), five = gridOffsets(5);
  assert.equal(three.length, 9);
  assert.equal(five.length, 25);
  assert.deepEqual(three[0], { row: 1, col: -1 });
  assert.deepEqual(three[4], { row: 0, col: 0 });
  assert.deepEqual(five[0], { row: 2, col: -2 });
  assert.deepEqual(five[12], { row: 0, col: 0 });
  assert.deepEqual(five[24], { row: -2, col: 2 });
  assert.equal(new Set(five.map((o) => `${o.row},${o.col}`)).size, 25);
});

test("grid cost: exact request counts, a daily points allowance across scans, and an override", () => {
  assert.equal(scanRequests(3), 10);
  assert.equal(scanRequests(5), 26);
  const now = Date.parse("2026-11-20T12:00:00Z");
  const scans = [scan({ ranks: Array(25).fill(1), at: "2026-11-20T09:00:00Z" }), scan({ at: "2026-11-20T08:00:00Z" }), scan({ ranks: Array(25).fill(1), at: "2026-11-18T08:00:00Z" })];
  assert.equal(pointsUsed(scans, now), 34, "only the last 24 hours count");
  const before = process.env.GRID_POINTS_PER_DAY;
  delete process.env.GRID_POINTS_PER_DAY;
  assert.equal(gridPointsPerDay(), 500);
  process.env.GRID_POINTS_PER_DAY = "200";
  assert.equal(gridPointsPerDay(), 200);
  process.env.GRID_POINTS_PER_DAY = "3";
  assert.equal(gridPointsPerDay(), 500, "below one scan is ignored");
  process.env.GRID_POINTS_PER_DAY = "5000";
  assert.equal(gridPointsPerDay(), 750, "no more than the 30 scans kept per location can count");
  if (before === undefined) delete process.env.GRID_POINTS_PER_DAY; else process.env.GRID_POINTS_PER_DAY = before;
});

test("grid series: the previous scan is the last comparable one; old scans without a size count as 3x3", () => {
  assert.equal(gridSize(scan({ id: "old" })), 3);
  assert.equal(gridSize(scan({ ranks: Array(25).fill(null) })), 5);
  const now = modern(all(1), { id: "n" }), other = modern(all(1), { id: "o", keyword: "dentist" }), was = modern(all(3), { id: "w" });
  assert.equal(previousOf([now, other, scan({}), was], now)!.id, "w");
  assert.equal(previousOf([now, other], now), undefined);
  assert.equal(top3Count(scan({ ranks: [1, 3, 4, null, 2, 20, null, 3, 9] })), 4);
  assert.equal(foundCount(scan({ ranks: [1, 3, 4, null, 2, 20, null, 3, 9] })), 7);
});

test("grid leaders: who is most often in the top 3, from the result lists only, never including the owner", () => {
  const cells = [["A", "me", "B", "C"], ["A", "B", "me"], ["B", "A", "D"], ["me", "D", "A"]];
  const l = gridLeaders(cells, "me");
  assert.deepEqual(l.map((x) => x.id), ["A", "B", "D", "C"]);
  assert.deepEqual(l[0], { id: "A", top3: 4, found: 4, avg: 1.8 }, "positions 1, 1, 2 and 3");
  assert.ok(!l.some((x) => x.id === "me"));
  assert.equal(gridLeaders(Array(25).fill(Array.from({ length: 20 }, (_, i) => `P${i}`)), "me").length, 5, "at most 5");
});

test("grid competitor movement: gained, lost, new and dropped out, only when both scans recorded competitors", () => {
  const prev = scan({ id: "p", leaders: [{ id: "A", top3: 5, found: 9, avg: 2 }, { id: "B", top3: 3, found: 9, avg: 3 }, { id: "C", top3: 2, found: 8, avg: 4 }] });
  const now = scan({ id: "n", leaders: [{ id: "A", top3: 7, found: 9, avg: 1.5 }, { id: "B", top3: 1, found: 9, avg: 5 }, { id: "D", top3: 2, found: 6, avg: 6 }] });
  const m = leaderMovement(now, prev)!;
  assert.deepEqual(m.moves.map((x) => [x.id, x.change]), [["A", "up"], ["B", "down"], ["D", "new"]]);
  assert.deepEqual(m.left.map((x) => x.id), ["C"]);
  assert.equal(leaderMovement(now, scan({ id: "old" })), null, "older scans without competitor data are not compared");
  assert.equal(leaderMovement(now, undefined), null);
});

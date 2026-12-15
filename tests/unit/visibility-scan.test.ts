import { afterEach, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// The one function behind every scan, as a background job would call it: no page, no session, only a user and a
// location. Demo store in a temporary folder; Google is a fake fetch.
process.chdir(mkdtempSync(path.join(os.tmpdir(), "gmb-scan-")));
process.env.APP_MODE = "demo";
process.env.SESSION_SECRET = "s".repeat(40);
delete process.env.TRUSTED_PROXY_HOPS;

const ME = "ChIJmine000001";
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const realFetch = globalThis.fetch, realError = console.error;
let db: typeof import("@/lib/store").db, run: typeof import("@/lib/visibility-scan").runVisibilityScan, runs: typeof import("@/lib/rank-store"), places: typeof import("@/lib/places"), limits: typeof import("@/lib/ratelimit");
let searches = 0, answer: () => Response | Promise<Response>;
before(async () => {
  db = (await import("@/lib/store")).db;
  run = (await import("@/lib/visibility-scan")).runVisibilityScan;
  runs = await import("@/lib/rank-store");
  places = await import("@/lib/places");
  limits = await import("@/lib/ratelimit");
});
beforeEach(() => {
  process.env.GOOGLE_PLACES_API_KEY = "AIzaFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE123";
  delete process.env.PLACES_QPM_GUARD;
  delete process.env.GRID_POINTS_PER_DAY;
  places.resetPlacesFallback();
  searches = 0;
  answer = () => json(200, { places: [{ id: "ChIJother00001" }, { id: ME }] });
  globalThis.fetch = (async (u: string | URL) => {
    if (!String(u).endsWith(":searchText")) return json(200, { id: ME, location: { latitude: 18.52, longitude: 73.85 } });
    searches++;
    return answer();
  }) as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; console.error = realError; });

let n = 0;
async function owner(placeId: string | undefined = ME) {
  const s = { userId: `scan-${++n}`, loc: "main" };
  await db.saveBusiness(s, { name: "Clinic", website: "", location: "Pune", category: "Dentist", type: "healthcare", audit: {}, createdAt: "", ...(placeId ? { placeId } : {}) });
  return s;
}
const manual = (keyword = "dentist") => ({ keyword, trigger: "manual" as const });

test("a scan saves its result and closes its run, for a background trigger as for a manual one", async () => {
  for (const trigger of ["manual", "weekly"] as const) {
    const s = await owner(), r = await run(s, { keyword: " Dentist ", trigger });
    assert.ok(r.ok);
    assert.deepEqual([r.leaders, (await db.getPlaces(s)).scans[0].leaders], [[{ id: "ChIJother00001", top3: 25, found: 25, avg: 1 }], [{ id: "ChIJother00001" }]], "counts are returned, only IDs are saved");
    assert.deepEqual([r.failed, r.quota, r.left, searches], [0, false, 19, trigger === "manual" ? 25 : 50]);
    const saved = (await db.getPlaces(s)).scans, [record] = await runs.listScanRuns(s);
    assert.deepEqual([saved.length, saved[0].id, saved[0].keyword, saved[0].ranks[0]], [1, r.scanId, "Dentist", 2]);
    assert.deepEqual([record.id, record.trigger, record.status, record.measured, record.total, Boolean(record.finishedAt)], [r.scanId, trigger, "succeeded", 25, 25, true]);
    assert.doesNotMatch(JSON.stringify(await db.getLocal(s, "visibility_scans", [])), /ChIJother|lat|rank|lease/, "the run holds no competitors, positions or coordinates");
  }
});

test("the same phrase is scanned once at a time per location; capitals and spacing do not matter", async () => {
  const s = await owner();
  // Google takes a moment, so the scans really overlap.
  answer = async () => { await new Promise((r) => setTimeout(r, 20)); return json(200, { places: [{ id: ME }] }); };
  const both = await Promise.all([run(s, manual("Skin Clinic")), run(s, manual(" skin   clinic ")), run(s, manual("skin clinic"))]);
  assert.equal(both.filter((r) => r.ok).length, 1);
  assert.ok(both.filter((r) => !r.ok).every((r) => !r.ok && r.reason === "running" && /already running/.test(r.error)));
  assert.equal(searches, 25);
  assert.ok((await run(s, manual("skin clinic"))).ok, "free again afterwards");
  const other = await Promise.all([run(s, manual("a1")), run(s, manual("b1"))]);
  assert.ok(other.every((r) => r.ok), "different phrases do not block each other");
});

test("ownership: a location that is not in the user's list, a bad phrase and a missing listing are refused before Google", async () => {
  const a = await owner(), b = await owner();
  await db.saveLocations(b.userId, { active: "main", ids: ["main", "branch"] });
  const tries = [
    [await run({ userId: a.userId, loc: "branch" }, manual()), /no longer exists/],
    [await run(a, manual("x")), /2 to 80/],
    [await run(await owner(""), manual()), /Place ID/],
  ] as const;
  for (const [r, why] of tries) assert.ok(!r.ok && r.reason === "invalid" && why.test(r.error), JSON.stringify(r));
  assert.equal(searches, 0);
});

test("how each failure is recorded, with the search allowance kept when nothing was sent", async () => {
  const last = async (s: { userId: string; loc: string }) => (await runs.listScanRuns(s))[0];
  const left = async (u: string) => (await limits.quotaLeft(`grid:${u}`, limits.gridLimit(500, 25))).left;
  console.error = () => undefined;

  for (const [status, reason] of [[429, "google_quota"], [403, "refused"], [503, "unavailable"]] as const) {
    places.resetPlacesFallback();
    const s = await owner();
    searches = 0;
    answer = () => json(status, { error: { code: status, status: status === 429 ? "RESOURCE_EXHAUSTED" : "X" } });
    const r = await run(s, manual());
    assert.ok(!r.ok && r.reason === reason);
    assert.equal(searches, 5, "the first five only, and no retry");
    assert.deepEqual([(await last(s)).status, (await last(s)).failureReason, (await db.getPlaces(s)).scans.length], ["failed", reason, 0]);
  }

  // Google is paused by the 429: the next user's scan sends nothing and keeps their allowance.
  places.resetPlacesFallback();
  answer = () => json(429, { error: { code: 429, status: "RESOURCE_EXHAUSTED" } });
  await run(await owner(), manual());
  searches = 0;
  const paused = await owner(), r = await run(paused, manual());
  assert.ok(!r.ok && r.reason === "google_quota" && r.retryAfterSec! > 0);
  assert.deepEqual([searches, await left(paused.userId)], [0, 525]);

  places.resetPlacesFallback();
  process.env.GRID_POINTS_PER_DAY = "25";
  answer = () => json(200, { places: [] });
  const s = await owner();
  assert.ok((await run(s, manual())).ok);
  const full = await run(s, manual("other"));
  assert.ok(!full.ok && full.reason === "app_limit");
});

test("a scan Google answered at fewer than half of the points is saved as incomplete", async () => {
  const s = await owner();
  let i = 0;
  answer = () => (++i % 5 === 1 || i % 5 === 2 ? json(200, { places: [{ id: ME }] }) : json(503, { error: { code: 503 } }));
  const r = await run(s, manual());
  assert.ok(r.ok && r.failed === 15);
  assert.deepEqual([(await runs.listScanRuns(s))[0].status, (await runs.listScanRuns(s))[0].measured], ["incomplete", 10]);
});

test("demo storage: a crashed run is closed as interrupted, a late result is refused, and removing a location removes its runs and phrases", async () => {
  const s = { userId: (await owner()).userId, loc: "b2" };
  await db.saveLocations(s.userId, { active: "main", ids: ["main", "b2"] });
  const k = await runs.addTrackedKeyword(s, "Skin  Clinic");
  assert.equal((await runs.addTrackedKeyword(s, "skin clinic")).id, k.id, "one entry per phrase");
  const start = (id: string) => runs.claimScanRun(s, { id, phrase: "skin clinic", placeId: ME, trigger: "weekly" });
  const first = (await start("r1"))!;
  assert.equal(await start("r2"), null);
  await db.updateLocal<{ leaseUntil: string }[]>(s, "visibility_scans", [], (l) => l.map((x) => ({ ...x, leaseUntil: "2026-01-01T00:00:00Z" })));
  const second = (await start("r3"))!;
  assert.equal(await runs.finishScanRun(s, first, { status: "succeeded", measured: 25 }), false);
  assert.equal(await runs.finishScanRun(s, second, { status: "succeeded", measured: 25 }), true);
  assert.deepEqual((await runs.listScanRuns(s)).map((x) => [x.id, x.status, x.failureReason, x.keywordId]), [["r3", "succeeded", undefined, k.id], ["r1", "failed", "interrupted", k.id]]);
  const main = { ...s, loc: "main" };
  assert.deepEqual([await runs.listScanRuns(main), await runs.listTrackedKeywords(main)], [[], []], "another location sees nothing");
  await db.removeLocation(s.userId, "b2");
  assert.deepEqual([await runs.listScanRuns(s), await runs.listTrackedKeywords(s)], [[], []]);
});

test("simultaneous scans stay within the daily allowance, over all locations together", async () => {
  process.env.GRID_POINTS_PER_DAY = "50";
  const { userId } = await owner();
  await db.saveLocations(userId, { active: "main", ids: ["main", "b2"] });
  await db.saveBusiness({ userId, loc: "b2" }, (await db.getBusiness({ userId, loc: "main" }))!);
  const all = await Promise.all(["p1", "p2", "p3", "p4"].map((k, i) => run({ userId, loc: i % 2 ? "b2" : "main" }, manual(k))));
  assert.deepEqual([all.filter((r) => r.ok).length, searches], [2, 50]);
  assert.ok(all.filter((r) => !r.ok).every((r) => !r.ok && r.reason === "app_limit" && /daily/.test(r.error)), JSON.stringify(all));
  assert.ok((await run(await owner(), manual())).ok, "another user has their own allowance");
});

test("the daily clean-up removes ended runs after 90 days without a new scan, and never a running one", async () => {
  const s = await owner(), day = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
  const base = { placeId: ME, trigger: "manual", total: 25 };
  await db.saveLocal(s, "visibility_scans", [
    { ...base, id: "live", phrase: "a1", status: "running", startedAt: day(200), leaseToken: "t", leaseUntil: day(-1) },
    { ...base, id: "crashed", phrase: "b1", status: "running", startedAt: day(2), leaseToken: "t", leaseUntil: day(2) },
    { ...base, id: "kept", phrase: "c1", status: "succeeded", startedAt: day(89), finishedAt: day(89) },
    { ...base, id: "old", phrase: "d1", status: "failed", failureReason: "timeout", startedAt: day(91), finishedAt: day(91) },
  ]);
  assert.equal(await runs.pruneScanRuns([s.userId]), 1);
  assert.deepEqual((await runs.listScanRuns(s)).map((r) => [r.id, r.status]), [["live", "running"], ["crashed", "failed"], ["kept", "succeeded"]]);
});

import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { competitorNames, resetCompetitorNames } from "@/lib/competitor-names";
import { gridLimit, placesLimit, competitorNamesLimit, hourlyLimitMessage, take } from "@/lib/ratelimit";
import { gridPointsPerDay, pointsFreeAt, scanRequests } from "@/lib/grid";
import { PlacesError, resetPlacesFallback } from "@/lib/places";

// Competitor names and the Places limits, against a fake fetch: no request leaves the machine.
const KEY = "AIzaFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE123";
const A = "ChIJaaaaaa0001", B = "ChIJbbbbbb0002", C = "ChIJcccccc0003";
const SETTINGS = ["PLACES_REQUESTS_PER_HOUR", "COMPETITOR_NAMES_PER_HOUR", "COMPETITOR_NAME_CACHE_SECONDS", "GRID_POINTS_PER_DAY"];
const realFetch = globalThis.fetch, realNow = Date.now;
let sent: { id: string; mask: string | null }[] = [];
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const quota = (details: object[] = []) => json(429, { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: `Quota exceeded for ${KEY}`, details } });
function fake(answer: (id: string) => Response | Promise<Response>) {
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    assert.equal(url.host, "places.googleapis.com", "only Places API (New)");
    const id = url.pathname.replace("/v1/places/", "");
    sent.push({ id, mask: new Headers(init?.headers).get("X-Goog-FieldMask") });
    return answer(id);
  }) as typeof fetch;
}
const named = (id: string) => json(200, { displayName: { text: `Name ${id.slice(-1)}` } });
const someone = () => `user-${Math.random()}`;
beforeEach(() => { process.env.GOOGLE_PLACES_API_KEY = KEY; for (const s of SETTINGS) delete process.env[s]; sent = []; resetCompetitorNames(); resetPlacesFallback(); });
afterEach(() => { globalThis.fetch = realFetch; Date.now = realNow; for (const s of SETTINGS) delete process.env[s]; });

test("names: one minimal request per different business, invalid IDs never sent", async () => {
  fake(named);
  const r = await competitorNames(someone(), [A, B, A, "../evil", B]);
  assert.deepEqual(r, { names: { [A]: "Name 1", [B]: "Name 2" }, gone: [] });
  assert.deepEqual(sent, [{ id: A, mask: "displayName" }, { id: B, mask: "displayName" }]);
});

test("names: kept for 10 minutes, then read again; 0 turns the cache off", async () => {
  fake(named);
  const u = someone();
  await competitorNames(u, [A, B]);
  await competitorNames(u, [A, B, C]);
  assert.equal(sent.length, 3, "only the new business is asked for");
  const start = realNow();
  Date.now = () => start + 11 * 60_000;
  await competitorNames(u, [A]);
  assert.equal(sent.length, 4);
  Date.now = realNow;
  resetCompetitorNames();
  process.env.COMPETITOR_NAME_CACHE_SECONDS = "0";
  sent = [];
  await competitorNames(u, [A]);
  await competitorNames(u, [A]);
  assert.equal(sent.length, 2);
});

test("names: two requests at the same time share one Google request", async () => {
  fake(async (id) => { await new Promise((r) => setTimeout(r, 30)); return named(id); });
  const [x, y] = await Promise.all([competitorNames(someone(), [A]), competitorNames(someone(), [A])]);
  assert.deepEqual([x.names, y.names, sent.length], [{ [A]: "Name 1" }, { [A]: "Name 1" }, 1]);
});

test("names: a Google quota error is called Google's, is not retried, and loaded names are kept", async () => {
  fake((id) => (id === B ? quota([{ reason: "RATE_LIMIT_EXCEEDED", metadata: { quota_unit: "1/min/{project}" } }]) : named(id)));
  const u = someone(), r = await competitorNames(u, [A, B]);
  assert.deepEqual([r.names, r.reason], [{ [A]: "Name 1" }, "google_quota"]);
  assert.match(r.error!, /^Google's own quota .* not your GMBmirror limit\. It is a per-minute quota, so try again in a minute\./);
  assert.ok(!r.error!.includes(KEY));
  assert.equal(sent.length, 2);
  // While Google is paused a retry sends nothing; afterwards it asks only for the missing one.
  assert.equal((await competitorNames(u, [A, B])).reason, "google_quota");
  assert.equal(sent.length, 2);
  resetPlacesFallback();
  fake(named);
  assert.deepEqual((await competitorNames(u, [A, B])).names, { [A]: "Name 1", [B]: "Name 2" });
  assert.equal(sent.length, 3);
});

test("names: 400 and 403 are not retried and never go to the older API; a closed listing is not an error", async () => {
  for (const status of [400, 403]) {
    sent = [];
    fake(() => json(status, { error: { code: status, status: "PERMISSION_DENIED", details: [{ reason: "ACCESS_DENIED" }] } }));
    const r = await competitorNames(someone(), [A]);
    assert.deepEqual([r.reason, r.names, sent.length], ["google", {}, 1]);
  }
  fake(() => json(404, { error: { code: 404, status: "NOT_FOUND" } }));
  assert.deepEqual(await competitorNames(someone(), [C]), { names: {}, gone: [C] });
});

test("names: their own limit, per user, counts only names really asked for, and says what is left and when", async () => {
  process.env.COMPETITOR_NAMES_PER_HOUR = "3";
  fake(named);
  const u = someone();
  await competitorNames(u, [A, B]);
  await competitorNames(u, [A, B]); // cached: free
  resetCompetitorNames();
  const r = await competitorNames(u, [A, B]);
  assert.equal(r.reason, "app_limit");
  assert.match(r.error!, /GMBmirror's own limit of 3 competitor names an hour \(this is not a Google limit\)\. This needs 2, and 1 is left\. The count starts again in about 60 minutes\./);
  assert.equal(sent.length, 2, "a refused lookup sends nothing");
  assert.equal((await competitorNames(someone(), [A, B])).error, undefined, "another user has their own count");
});

test("limits: defaults, settings, and unusable settings fall back to the default", () => {
  const all = () => [placesLimit().limit, gridPointsPerDay(), competitorNamesLimit().limit];
  assert.deepEqual(all(), [500, 500, 100]);
  Object.assign(process.env, { PLACES_REQUESTS_PER_HOUR: "800", GRID_POINTS_PER_DAY: "250", COMPETITOR_NAMES_PER_HOUR: "40" });
  assert.deepEqual(all(), [800, 250, 40]);
  for (const bad of ["0", "-5", "lots", "Infinity"]) {
    Object.assign(process.env, { PLACES_REQUESTS_PER_HOUR: bad, GRID_POINTS_PER_DAY: bad, COMPETITOR_NAMES_PER_HOUR: bad });
    assert.deepEqual(all(), [500, 500, 100], bad);
  }
});

test("limits: all 20 daily scans and their names fit in one hour, far past the old 60 requests", async () => {
  const u = someone(), points = scanRequests() - 1, hourly = gridLimit(gridPointsPerDay(), points);
  for (let i = 0; i < 20; i++) {
    assert.ok(take(`places:${u}`, placesLimit()).ok && take(`grid:${u}`, hourly, points).ok && take(`names:${u}`, competitorNamesLimit(), 5).ok, `scan ${i + 1}`);
  }
  assert.equal(take(`names:${u}`, competitorNamesLimit()).ok, false, "there is still a limit");
  assert.match(await hourlyLimitMessage("grid searches", `grid:${u}`, hourly, 50), /This needs 50, and 25 are left/);
});

test("daily points: the time the next scan fits is 24 hours after the scan that frees enough", () => {
  const now = Date.parse("2026-12-15T12:00:00Z"), s = (h: number, n = 25) => ({ at: new Date(now - h * 3_600_000).toISOString(), ranks: Array(n).fill(1) });
  assert.equal(pointsFreeAt([s(1), s(2)], 25, 75, now), undefined, "it fits now");
  assert.equal(pointsFreeAt([s(1), s(5, 9), s(20)], 25, 59, now), now + 4 * 3_600_000);
  assert.equal(pointsFreeAt([s(1), s(20, 9), s(3)], 25, 59, now), now + 21 * 3_600_000, "the 9 points that come back first are not enough");
});

test("Google quota errors give Google's own retry time when it sends one", () => {
  const e = (details: object[]) => new PlacesError(429, { status: "RESOURCE_EXHAUSTED", details }, KEY);
  assert.match(e([{ retryDelay: "17.2s" }]).message, /Google says to try again in 18 seconds/);
  assert.match(e([{ metadata: { quota_unit: "1/d/{project}" } }]).message, /daily quota/);
  assert.equal(e([]).quota, true);
  assert.equal(new PlacesError(403, {}).quota, false);
});

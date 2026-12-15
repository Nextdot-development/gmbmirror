import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { findPlaces, LegacyPlacesError, placeName, PlacesError, resetPlacesFallback, scanGrid } from "@/lib/places";
import { PlacesBusy } from "@/lib/places-guard";
import { competitorNames, resetCompetitorNames } from "@/lib/competitor-names";
import { placesMinuteLimit, quotaLeft, competitorNamesLimit } from "@/lib/ratelimit";

// The per-minute guard shared by all users, against a fake fetch: no request leaves the machine.
const KEY = "AIzaFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE123", ME = "ChIJmine000001", PUNE = { lat: 18.5204, lng: 73.8567 };
const realFetch = globalThis.fetch, realNow = Date.now, realError = console.error;
let sent = 0, down: (() => Response) | undefined;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const quota = (details: object[] = []) => () => json(429, { error: { code: 429, status: "RESOURCE_EXHAUSTED", details } });
beforeEach(() => {
  process.env.GOOGLE_PLACES_API_KEY = KEY;
  delete process.env.PLACES_QPM_GUARD;
  resetPlacesFallback();
  resetCompetitorNames();
  sent = 0;
  down = undefined;
  console.error = () => undefined;
  globalThis.fetch = (async () => { sent++; return down ? down() : json(200, { displayName: { text: "N" }, places: [{ id: ME }] }); }) as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; Date.now = realNow; console.error = realError; });
const busy = (cause: string) => (e: unknown) => e instanceof PlacesBusy && e.cause === cause && e.retryAfterSec > 0 && !e.message.includes(KEY);

test("the setting: default 300, never below one scan, unusable values ignored", () => {
  for (const [v, want] of [[undefined, 300], ["120", 120], ["5", 25], ["0", 300], ["x", 300]] as const) {
    if (v === undefined) delete process.env.PLACES_QPM_GUARD; else process.env.PLACES_QPM_GUARD = v;
    assert.equal(placesMinuteLimit().limit, want, String(v));
  }
});

test("one count for everybody: many requests at once never pass the limit, and it opens again after a minute", async () => {
  process.env.PLACES_QPM_GUARD = "30";
  const all = await Promise.allSettled(Array.from({ length: 80 }, (_, i) => placeName(`ChIJplace${i}xx`)));
  assert.equal(sent, 30);
  assert.ok(all.filter((r) => r.status === "rejected").every((r) => busy("guard")(r.reason)));
  const t = realNow() + 61_000;
  Date.now = () => t;
  await placeName(ME);
  assert.equal(sent, 31);
});

test("a scan is counted whole: it runs completely or sends nothing", async () => {
  process.env.PLACES_QPM_GUARD = "60";
  const scans = await Promise.allSettled([1, 2, 3].map(() => scanGrid(ME, "dentist", PUNE)));
  assert.deepEqual(scans.map((s) => s.status), ["fulfilled", "fulfilled", "rejected"]);
  assert.ok(busy("guard")((scans[2] as PromiseRejectedResult).reason));
  assert.equal(sent, 50);
  assert.ok(scans.slice(0, 2).every((s) => s.status === "fulfilled" && s.value.failed === 0));
  await placeName(ME); // Google counts each method apart, and so does the guard
  assert.equal(sent, 51);
});

test("Google's 429 pauses that method for everyone until Google's retry time; nothing is sent or retried meanwhile", async () => {
  const t = realNow();
  Date.now = () => t;
  down = quota([{ retryDelay: "17.2s" }]);
  await assert.rejects(placeName(ME), (e) => e instanceof PlacesError && e.quota);
  assert.equal(sent, 1);
  down = undefined;
  for (let i = 0; i < 5; i++) await assert.rejects(placeName(ME), busy("google_quota"));
  assert.equal(sent, 1);
  await scanGrid(ME, "dentist", PUNE); // another method has its own quota
  assert.equal(sent, 26);
  Date.now = () => t + 18_500;
  assert.equal(await placeName(ME), "N");
});

test("the pause without a retry time: a minute, or 15 minutes for a daily quota; a wild value is capped at an hour", async () => {
  for (const [details, sec] of [[[], 60], [[{ metadata: { quota_unit: "1/d/{project}" } }], 900], [[{ retryDelay: "999999s" }], 3600]] as const) {
    resetPlacesFallback();
    down = quota([...details]);
    await assert.rejects(placeName(ME));
    await assert.rejects(placeName(ME), (e) => e instanceof PlacesBusy && e.retryAfterSec <= sec && e.retryAfterSec > sec - 3);
  }
});

test("400 and 403 do not pause anything, and are not repeated", async () => {
  for (const code of [400, 403]) {
    sent = 0;
    down = () => json(code, { error: { code, status: "X" } });
    await assert.rejects(placeName(ME), PlacesError);
    assert.equal(sent, 1);
  }
  down = undefined;
  assert.equal(await placeName(ME), "N");
});

test("the older API is guarded too, and its own quota answer pauses it", async () => {
  const urls: string[] = [];
  globalThis.fetch = (async (u: string | URL) => {
    urls.push(new URL(String(u)).host);
    return urls.at(-1) === "places.googleapis.com" ? json(403, { error: { code: 403, status: "PERMISSION_DENIED", details: [{ reason: "ACCESS_DENIED" }] } }) : json(200, { status: "OVER_QUERY_LIMIT" });
  }) as typeof fetch;
  await assert.rejects(findPlaces("A", "Pune"), LegacyPlacesError);
  await assert.rejects(findPlaces("A", "Pune"), busy("google_quota"));
  assert.deepEqual(urls, ["places.googleapis.com", "maps.googleapis.com"]);
});

test("names held back by the guard say so and are not counted against the user", async () => {
  process.env.PLACES_QPM_GUARD = "25";
  await Promise.all(Array.from({ length: 24 }, (_, i) => placeName(`ChIJother${i}xx`)));
  const u = `user-${Math.random()}`, r = await competitorNames(u, ["ChIJaaaaaa0001", "ChIJbbbbbb0002", "ChIJcccccc0003"]);
  assert.deepEqual([Object.keys(r.names).length, r.reason], [1, "busy"]);
  assert.match(r.error!, /not your own limit\. Nothing was sent to Google/);
  assert.equal((await quotaLeft(`competitor-names:${u}`, competitorNamesLimit())).left, 99);
});

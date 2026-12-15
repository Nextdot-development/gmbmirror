import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { PlacesError, resetPlacesFallback, scanGrid } from "@/lib/places";
import { CentreNeeded, gridCentre } from "@/lib/grid-centre";
import { snapshotFrom } from "@/lib/business-sync";
import { distanceKm, gridPoints } from "@/lib/grid";
import type { GbpProfile } from "@/lib/gbp-api";
import type { GbpProfileSnapshot } from "@/lib/types";

// A visibility grid scan against a fake fetch: no request leaves the machine.
const KEY = "AIzaFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE123", ME = "ChIJmine000001", PUNE = { lat: 18.5204, lng: 73.8567 };
const realFetch = globalThis.fetch;
type Sent = { path: string; mask: string; body: any };
let sent: Sent[] = [];
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const down = () => json(503, { error: { code: 503, status: "UNAVAILABLE", message: "down" } });
const list = (...ids: string[]) => json(200, { places: ids.map((id) => ({ id })) });
/** `answer` gets the grid point (0 to 24) of a search, or the path of a listing read. */
function fake(answer: (point: number, sent: Sent) => Response | Promise<Response>) {
  const cells = gridPoints(PUNE);
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    assert.equal(url.host, "places.googleapis.com", "only Places API (New)");
    const s = { path: url.pathname, mask: new Headers(init?.headers).get("X-Goog-FieldMask")!, body: init?.body ? JSON.parse(String(init.body)) : undefined };
    sent.push(s);
    const c = s.body?.locationBias.circle.center;
    return answer(c ? cells.findIndex((p) => p.lat === c.latitude && p.lng === c.longitude) : -1, s);
  }) as typeof fetch;
}
beforeEach(() => { process.env.GOOGLE_PLACES_API_KEY = KEY; sent = []; resetPlacesFallback(); });
afterEach(() => { globalThis.fetch = realFetch; });

test("25 searches, free IDs-only field mask, English, India, service-area businesses included", async () => {
  fake(() => list("ChIJother00001", ME));
  const r = await scanGrid(ME, "dentist", PUNE);
  assert.equal(sent.length, 25);
  assert.equal(new Set(sent.map((s) => JSON.stringify(s.body.locationBias.circle.center))).size, 25);
  for (const s of sent) {
    assert.equal(s.mask, "places.id");
    assert.deepEqual([s.body.textQuery, s.body.languageCode, s.body.regionCode, s.body.includePureServiceAreaBusinesses, s.body.pageSize], ["dentist", "en", "IN", true, 20]);
    const c = s.body.locationBias.circle.center;
    assert.ok(distanceKm(PUNE, { lat: c.latitude, lng: c.longitude }) <= 3);
  }
  assert.ok(r.points.every((p, i) => p.status === "found" && p.rank === 2 && p.count === 2 && p.lat === gridPoints(PUNE)[i].lat && Date.parse(p.at) > 0));
  assert.deepEqual(r.leaders, [{ id: "ChIJother00001", top3: 25, found: 25, avg: 1 }]);
});

test("the business is matched by its exact Place ID only", async () => {
  fake(() => list(`${ME}X`, ME.toLowerCase(), ME.slice(0, -1)));
  const near = await scanGrid(ME, "dentist", PUNE);
  assert.ok(near.points.every((p) => p.status === "not_found" && p.rank === undefined && p.count === 3), "similar IDs are other businesses");
  fake(() => list(`${ME}X`, ME));
  assert.deepEqual((await scanGrid(ME, "dentist", PUNE)).ranks, Array(25).fill(2));
});

test("not found keeps the real number of results, even none, and never a position", async () => {
  fake((i) => (i === 0 ? json(200, {}) : list("ChIJother00001", "ChIJother00002", "ChIJother00003")));
  const r = await scanGrid(ME, "dentist", PUNE);
  assert.deepEqual([r.points[0].status, r.points[0].count, r.points[1].count, r.failed], ["not_found", 0, 3, 0]);
  assert.deepEqual(r.ranks, Array(25).fill(null));
});

test("partial failure: measured points are kept, failed ones are marked with a reason and no position", async () => {
  fake((i) => {
    if (i === 3) return json(403, { error: { code: 403, status: "PERMISSION_DENIED", message: `no ${KEY}` } });
    if (i === 20) return down();
    if (i === 21) throw new DOMException("late", "TimeoutError");
    if (i === 22) return new Response("<html>", { status: 200 });
    return list(ME, "ChIJother00001");
  });
  const r = await scanGrid(ME, "dentist", PUNE);
  assert.equal(r.failed, 4);
  assert.deepEqual([3, 20, 21, 22].map((i) => [r.points[i].status, r.points[i].error, r.points[i].rank, r.points[i].count]),
    [["failed", "refused", undefined, undefined], ["failed", "unavailable", undefined, undefined], ["failed", "timeout", undefined, undefined], ["failed", "unavailable", undefined, undefined]]);
  assert.equal(r.points.filter((p) => p.status === "found" && p.rank === 1).length, 21);
  assert.deepEqual(r.leaders, [{ id: "ChIJother00001", top3: 21, found: 21, avg: 2 }], "failed points are not counted");
  assert.ok(!JSON.stringify(r).includes(KEY));
});

test("Google's quota runs out part-way: no more searches are sent, nothing is retried, and measured points are kept", async () => {
  fake((i) => (i === 7 ? json(429, { error: { code: 429, status: "RESOURCE_EXHAUSTED" } }) : list(ME)));
  const r = await scanGrid(ME, "dentist", PUNE);
  assert.equal(sent.length, 10, "the batch under way, then stop");
  assert.deepEqual([r.points.length, r.failed, r.points.filter((p) => p.status === "found").length], [25, 16, 9]);
  assert.ok([7, 10, 24].every((i) => r.points[i].status === "failed" && r.points[i].error === "quota" && r.points[i].rank === undefined));
});

test("at most five searches run at the same time", async () => {
  let now = 0, most = 0;
  fake(async () => { most = Math.max(most, ++now); await new Promise((r) => setTimeout(r, 2)); now--; return list(ME); });
  await scanGrid(ME, "dentist", PUNE);
  assert.equal(most, 5);
});

test("complete failure: Google's reason is thrown, nothing is returned to save, and the other 20 points are not tried", async () => {
  fake(down);
  await assert.rejects(scanGrid(ME, "dentist", PUNE), (e: Error) => e instanceof PlacesError && /problems/.test(e.message));
  assert.equal(sent.length, 5);
});

/* ---------------- the middle of the grid ---------------- */

const profile = (over: Partial<GbpProfileSnapshot> = {}): GbpProfileSnapshot => ({ location: "locations/1", fetchedAt: "", title: "Clinic", hours: [], verified: true, placeId: ME, serviceAreaOnly: false, latlng: PUNE, ...over });
const listing = (extra: object = {}) => json(200, { id: ME, location: { latitude: 18.6, longitude: 73.9 }, ...extra });

test("centre: the verified Business Profile's own position is used, without asking Google again", async () => {
  fake(() => assert.fail("no request needed"));
  assert.deepEqual(await gridCentre(ME, profile(), undefined), { centre: PUNE, source: "gbp", requests: 0 });
});

test("centre: without that position, the public listing of exactly this Place ID", async () => {
  fake(() => listing());
  const from = { centre: { lat: 18.6, lng: 73.9 }, source: "listing", requests: 1 };
  assert.deepEqual(await gridCentre(ME, profile({ latlng: undefined }), undefined), from);
  assert.deepEqual(await gridCentre(ME, profile({ verified: false }), undefined), from, "an unverified profile's pin is not trusted");
  assert.deepEqual(await gridCentre(ME, profile({ placeId: "ChIJanother001" }), undefined), from, "another listing's profile is not used");
  // A public position wins over one typed by the owner.
  assert.deepEqual(await gridCentre(ME, undefined, { ...PUNE, placeId: ME, at: "" }), from);
  assert.ok(sent.every((s) => s.path === `/v1/places/${ME}`));
  assert.deepEqual(sent.map((s) => s.mask), ["id,location", "id,location", "id,location,pureServiceAreaBusiness", "id,location,pureServiceAreaBusiness"], "the dearer field only when the profile does not say");
});

test("centre: a service-area business is never centred on Google's position; the owner must confirm one for this listing", async () => {
  const own = { ...PUNE, placeId: ME, at: "" };
  // Known from the Business Profile, even if it has a pin: no request at all.
  fake(() => assert.fail("no request needed"));
  await assert.rejects(gridCentre(ME, profile({ serviceAreaOnly: true }), undefined), CentreNeeded);
  assert.deepEqual(await gridCentre(ME, profile({ serviceAreaOnly: true }), own), { centre: PUNE, source: "owner", requests: 0 });
  await assert.rejects(gridCentre(ME, profile({ serviceAreaOnly: true }), { ...own, placeId: "ChIJanother001" }), CentreNeeded);
  // Known only from the listing.
  fake(() => listing({ pureServiceAreaBusiness: true }));
  await assert.rejects(gridCentre(ME, undefined, undefined), CentreNeeded);
  assert.equal((await gridCentre(ME, undefined, own)).source, "owner");
  fake(() => json(200, { id: ME }));
  await assert.rejects(gridCentre(ME, undefined, undefined), CentreNeeded);
});

test("centre: when Google fails, the failure is reported; the owner's point does not silently replace it", async () => {
  fake(down);
  await assert.rejects(gridCentre(ME, undefined, { ...PUNE, placeId: ME, at: "" }), PlacesError);
});

test("the Business Profile snapshot keeps the position and whether there is a public address", () => {
  const p: GbpProfile = { title: "Clinic", address: "", hasHours: false, hours: [], serviceAreaOnly: true };
  assert.equal(snapshotFrom(p, "locations/1").serviceAreaOnly, true);
  assert.deepEqual([snapshotFrom({ ...p, serviceAreaOnly: false, latlng: PUNE }, "locations/1")].map((s) => [s.serviceAreaOnly, s.latlng]), [[false, PUNE]]);
});

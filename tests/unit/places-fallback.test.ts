import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { findPlaces, fromLegacy, keywordRanks, LegacyPlacesError, PlacesError, profileAudit, resetPlacesFallback, scanGrid } from "@/lib/places";
import type { Business } from "@/lib/types";

// A fake fetch: no request leaves the machine. Each test says how the new and the older API answer.
const KEY = "AIzaFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE123";
const realFetch = globalThis.fetch;
let calls: string[] = [];
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const denied = () => json(403, { error: { code: 403, status: "PERMISSION_DENIED", message: "Permission denied on the service.", details: [{ reason: "ACCESS_DENIED" }] } });

function fakeGoogle(handlers: { modern: (url: URL, body: any) => Response; older: (url: URL) => Response }) {
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.host === "places.googleapis.com") {
      calls.push(`new ${url.pathname}`);
      return handlers.modern(url, init?.body ? JSON.parse(String(init.body)) : undefined);
    }
    calls.push(`old ${url.pathname.split("/").slice(-2, -1)[0]}`);
    assert.equal(url.searchParams.get("key"), KEY);
    return handlers.older(url);
  }) as typeof fetch;
}

const business = { type: "healthcare", category: "Dentist", location: "Pune", name: "Sunrise Dental" } as unknown as Business;
const oldPlace = (id: string, extra: object = {}) => ({ place_id: id, name: `Place ${id}`, types: ["dentist", "health", "point_of_interest"], rating: 4.6, user_ratings_total: 120, ...extra });

beforeEach(() => {
  process.env.GOOGLE_PLACES_API_KEY = KEY;
  calls = [];
  resetPlacesFallback();
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

test("the new API is used when Google allows it; the older one is not called", async () => {
  fakeGoogle({ modern: () => json(200, { places: [{ id: "ChIJnew0000001", displayName: { text: "New result" } }] }), older: () => assert.fail("older API called") });
  const r = await findPlaces("Sunrise Dental", "Pune");
  assert.equal(r[0].name, "New result");
  assert.deepEqual(calls, ["new /v1/places:searchText"]);
});

test("new API refused: the older API answers, and for 10 minutes the new API is not retried", async () => {
  fakeGoogle({ modern: denied, older: () => json(200, { status: "OK", candidates: [oldPlace("ChIJold0000001")] }) });
  assert.equal((await findPlaces("Sunrise Dental", "Pune"))[0].id, "ChIJold0000001");
  assert.equal((await findPlaces("Sunrise Dental", "Pune"))[0].id, "ChIJold0000001");
  assert.deepEqual(calls, ["new /v1/places:searchText", "old findplacefromtext", "old findplacefromtext"]);
});

test("both refused: the error explains the Places API (New) setting to fix and never contains the key", async () => {
  fakeGoogle({ modern: denied, older: () => json(200, { status: "REQUEST_DENIED", error_message: `The key ${KEY} is not allowed.` }) });
  await assert.rejects(findPlaces("Sunrise Dental", "Pune"), (e: Error) => e instanceof PlacesError && /Places API \(New\)/.test(e.message) && !e.message.includes(KEY));
});

test("other older-API failures are reported as they are, without the key", async () => {
  fakeGoogle({ modern: denied, older: () => json(200, { status: "OVER_QUERY_LIMIT", error_message: `quota for ${KEY}` }) });
  await assert.rejects(findPlaces("Sunrise Dental", "Pune"), (e: Error) => e instanceof LegacyPlacesError && /quota/.test(e.message) && !e.message.includes(KEY));
});

test("profile audit through the older API scores the same fields", async () => {
  fakeGoogle({
    modern: denied,
    older: () =>
      json(200, {
        status: "OK",
        result: oldPlace("ChIJold0000001", { business_status: "OPERATIONAL", photos: Array(10).fill({}), opening_hours: { open_now: true }, website: "https://x.example", formatted_phone_number: "098765 43210" }),
      }),
  });
  const a = await profileAudit("ChIJold0000001", business);
  assert.equal(a.score, 10 + 15 + 20 + 15 + 15 + 10 + 10 + 5);
  assert.equal(a.items.find((i) => i.label === "Primary category")?.value, "Dentist");
});

test("a keyword check through the older API: photo counts unknown, so no photo comparison is made", async () => {
  fakeGoogle({
    modern: denied,
    older: (url) =>
      url.pathname.includes("textsearch")
        ? json(200, { status: "OK", results: [oldPlace("ChIJcomp000001", { photos: [{}] }), oldPlace("ChIJcomp000002"), oldPlace("ChIJmine000001", { user_ratings_total: 3, rating: 4.0 })] })
        : assert.fail("details not needed: the business is in the list"),
  });
  const [v] = (await keywordRanks("ChIJmine000001", "Pune", ["dentist"])).views;
  assert.equal(v.position, 3);
  assert.ok(v.list.every((p) => p.photos === undefined));
  assert.equal(v.metrics.find((m) => m.metric === "reviews")!.ahead, 2);
  assert.equal(v.metrics.find((m) => m.metric === "photos")?.known ?? 0, 0);
});

test("visibility grid: never answered by the older API; the refusal explains the setting to fix", async () => {
  fakeGoogle({ modern: denied, older: () => assert.fail("the grid must not use the older API") });
  await assert.rejects(scanGrid("ChIJmine000001", "dentist", { lat: 18.52, lng: 73.85 }), (e: Error) => e instanceof PlacesError && /Places API \(New\)/.test(e.message) && !e.message.includes(KEY));
  assert.equal(calls.length, 5, "it stops after the first five points");
  // Also right after another feature fell back, while that feature skips the new API.
  fakeGoogle({ modern: denied, older: () => json(200, { status: "OK", candidates: [oldPlace("ChIJold0000001")] }) });
  await findPlaces("Sunrise Dental", "Pune");
  calls = [];
  fakeGoogle({ modern: () => json(200, { places: [{ id: "ChIJmine000001" }] }), older: () => assert.fail("older API called") });
  assert.equal((await scanGrid("ChIJmine000001", "dentist", { lat: 18.52, lng: 73.85 })).points.length, 25);
  assert.ok(calls.every((c) => c.startsWith("new ")));
});

test("the specific type is chosen over broad groups such as health", () => {
  assert.equal(fromLegacy({ place_id: "ChIJx", types: ["health", "hospital", "point_of_interest", "establishment"] }).primaryTypeDisplayName?.text, "Hospital");
  assert.equal(fromLegacy({ place_id: "ChIJx", types: ["health", "point_of_interest"] }).primaryTypeDisplayName?.text, "Health");
});

test("older-API places map onto the new shape", () => {
  const p = fromLegacy({ place_id: "ChIJx", name: "A", types: ["point_of_interest", "dental_clinic"], geometry: { location: { lat: 1, lng: 2 } } }, true);
  assert.deepEqual(
    { id: p.id, name: p.displayName?.text, type: p.primaryTypeDisplayName?.text, loc: p.location, limited: p.photosLimited },
    { id: "ChIJx", name: "A", type: "Dental clinic", loc: { latitude: 1, longitude: 2 }, limited: true },
  );
});

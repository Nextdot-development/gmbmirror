import { test } from "node:test";
import assert from "node:assert/strict";
import { gridPattern, scanHeadline } from "@/lib/grid";
import { checkReading, scanFacts } from "@/lib/grid-insight";
import type { GridScan } from "@/lib/types";

const scan = (ranks: (number | null)[], extra: Partial<GridScan> = {}): GridScan => ({
  id: "s", keyword: "best ai company in jamshedpur", size: 5, maxKm: 3, source: "places_new", at: "2026-12-15T10:00:00Z", ranks,
  centre: { lat: 22.80461, lng: 86.20291 }, leaders: [{ id: "ChIJrival00001" }, { id: "ChIJrival00002" }], ...extra,
});
const only = (at: Record<number, number>) => Array.from({ length: 25 }, (_, i) => at[i] ?? null);
const b = { name: "Example", location: "Jamshedpur", services: ["AI chatbots"], keywords: [] };
const good = {
  headline: "You appear only at your own address", meaning: "The same businesses may be listed across the city for this phrase, at all 25 points.",
  actions: [{ title: "List each service", detail: "Add AI chatbots to the Services section of your profile." }],
  phrases: [{ phrase: "ai chatbot company", why: "Matches a service you list." }],
};

test("the pattern and headline come from the counts", () => {
  const p = gridPattern(scan(only({ 12: 20 })));
  assert.equal(p.level, "patchy");
  assert.deepEqual([p.centre.found, p.near, p.far.measured], [1, { found: 0, top3: 0, measured: 8 }, 16]);
  assert.equal(scanHeadline(scan(only({ 12: 20 }))), "You only appear right at your own address.");
  assert.equal(scanHeadline(scan(only({ 12: 2, 7: 5 }))), "You only appear close to your own address.");
  assert.equal(scanHeadline(scan(only({}))), "You were not in the results at any of the 25 points.");
  assert.equal(scanHeadline(scan(Array(25).fill(1))), "You are in the top 3 at 25 of 25 points.");
  const north = gridPattern(scan(only({ 0: 1, 1: 4 }))).sides;
  assert.deepEqual([north.north.found, north.south.found, north.west.found, north.east.found], [2, 0, 2, 0]);
});

test("points Google did not answer are left out of the pattern", () => {
  const points = Array.from({ length: 25 }, (_, i) => ({ status: i < 5 ? ("failed" as const) : ("not_found" as const), at: "" }));
  assert.equal(gridPattern(scan(only({}), { points })).sides.north.measured, 5);
  assert.match(scanHeadline(scan(only({}), { points })), /any of the 20 points/);
});

test("Claude is sent the owner's counts only: no Place IDs, no coordinates, no competitor figures", () => {
  const comparison = { at: "", query: "q", position: 4, compared: 17, metrics: [{ metric: "Reviews" as never, known: 17, ahead: 13, behind: 4 }] };
  const sent = JSON.stringify(scanFacts(b, "a software company", scan(only({ 12: 20 })), { comparison }));
  assert.doesNotMatch(sent, /ChIJ|22\.80|86\.20/);
  assert.match(sent, /Reviews: most compared businesses are ahead of the owner/);
  assert.doesNotMatch(sent, /17|13|Competitor [A-E]/, "the saved reading could repeat them");
});

test("a reading is accepted only when its figures are in the facts and it promises nothing", () => {
  const facts = scanFacts(b, "a software company", scan(only({ 12: 20 })), { scanned: ["ai agency"] });
  assert.equal(checkReading(good, facts, false)?.phrases.length, 1);
  assert.equal(checkReading({ ...good, meaning: "You are missing from 96% of the area around your business today." }, facts, false), null);
  assert.equal(checkReading({ ...good, headline: "We guarantee you will rank first" }, facts, false), null);
  assert.equal(checkReading("not json", facts, false), null);
  assert.equal(checkReading({ ...good, actions: [{ title: "Promise", detail: "Say the top spot is guaranteed to them." }] }, facts, false), null);
  const r = checkReading({ ...good, phrases: [{ phrase: "AI  Agency", why: "Already scanned." }, { phrase: "Best AI company in Jamshedpur", why: "The same one." }] }, facts, false);
  assert.deepEqual(r?.phrases, []);
});

test("healthcare: superlative phrases and offers are left out", () => {
  const facts = scanFacts(b, "a dental clinic", scan(only({ 12: 20 })));
  const r = checkReading({ ...good, actions: [...good.actions, { title: "Run a Diwali offer", detail: "Post a special offer with a discount on braces." }], phrases: [{ phrase: "best dentist", why: "Common search." }, { phrase: "root canal", why: "A service." }] }, facts, true);
  assert.deepEqual([r?.actions.length, r?.phrases.map((p) => p.phrase)], [1, ["root canal"]]);
});

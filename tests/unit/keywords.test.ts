import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { bandOf, cleanPhrases, currentResults, gapsOf, MAX_KEYWORDS, searchFor, tally } from "@/lib/keywords";
import { checkIdeas, checkPlan, researchFacts } from "@/lib/keyword-plan";
import { suggestKeywords } from "@/lib/ai";
import { keywordRanks, resetPlacesFallback } from "@/lib/places";
import type { Business, KeywordResult } from "@/lib/types";

// Keyword competitor research. A fake fetch: no request leaves the machine.
const biz = (o: Partial<Business> = {}) => ({ name: "City Neuro Clinic", website: "https://www.neuro.example/home?x=1", location: "Pune", category: "Doctor / Clinic", type: "healthcare", audit: {}, services: ["Spine surgery"], createdAt: "2026-11-01T00:00:00Z", ...o }) as Business;
const result = (phrase: string, position: number | null, o: Partial<KeywordResult> = {}): KeywordResult => ({ phrase, position, compared: 10, metrics: [{ metric: "reviews", known: 10, ahead: 8, behind: 2 }], ...o });
const realFetch = globalThis.fetch;
beforeEach(() => { process.env.GOOGLE_PLACES_API_KEY = "test-key"; process.env.ANTHROPIC_API_KEY = "test-key"; delete process.env.GOOGLE_PLACES_BASE_URL; resetPlacesFallback(); });
afterEach(() => { globalThis.fetch = realFetch; });

test("phrases are tidied, without repeats, at most 8, and searched in the owner's city", () => {
  assert.deepEqual(cleanPhrases([" Spine  surgeon ", "spine surgeon", "x", "neurosurgeon"]), ["Spine surgeon", "neurosurgeon"]);
  assert.equal(cleanPhrases(Array.from({ length: 20 }, (_, i) => `keyword ${i}`)).length, MAX_KEYWORDS);
  assert.equal(searchFor("spine surgeon near me", "Pune"), "spine surgeon in Pune");
  assert.equal(searchFor("spine surgeon Pune", "Pune"), "spine surgeon Pune");
});

test("bands, totals and gaps come from the counts", () => {
  assert.deepEqual([1, 3, 4, 10, 11, null].map(bandOf), ["top3", "top3", "top10", "top10", "low", "missing"]);
  assert.deepEqual(tally([1, 3, 4, 11, null].map((p) => result("x", p))), { total: 5, top3: 2, top10: 3, low: 1, missing: 1 });
  assert.deepEqual(gapsOf([{ metric: "rating", known: 10, ahead: 4, behind: 6 }, { metric: "reviews", known: 10, ahead: 8, behind: 2 }, { metric: "photos", known: 0, ahead: 0, behind: 0 }]).map((g) => g.text), ["8 of 10 have more reviews"]);
  const snap = { at: "", query: "q", position: 1, compared: 9, metrics: [], keywords: [result("Spine Surgeon", 2), result("removed", 1)] };
  assert.deepEqual(currentResults(snap, ["not checked", "spine surgeon"]).map((k) => k.phrase), ["Spine Surgeon"]);
});

test("suggestions: repeats, the business's own name, the city and forbidden medical wording are left out", () => {
  const raw = { about: "A neurosurgeon.", keywords: [{ phrase: "neurosurgeon in Pune", group: "main", why: "w" }, { phrase: "Neurosurgeon", group: "main" }, { phrase: "City Neuro Clinic", group: "main" }, { phrase: "best spine surgeon", group: "speciality" }, { phrase: "brain tumour surgeon", group: "odd" }, "junk", { phrase: 5 }] };
  assert.deepEqual(checkIdeas(raw, biz())!.ideas.map((i) => [i.phrase, i.group]), [["neurosurgeon", "main"], ["brain tumour surgeon", "speciality"]]);
  assert.equal(checkIdeas({ keywords: [] }, biz()), null);
  assert.equal(checkIdeas("text", biz()), null);
});

const good = { headline: "Strong for one search, unseen for the other", summary: "You are shown for one search. For the other, your profile may not name the service.", actions: [{ title: "List spine surgery", detail: "Add it in the Services section of your profile." }, { title: "Promise results", detail: "Say that a top position is guaranteed." }],
  keywords: [{ phrase: "spine surgeon", why: "Your profile may not name this service.", next: "Add spine surgery as a service.", service: { name: "Spine surgery", description: "Consultation and surgery for back and neck problems." } }, { phrase: "neurosurgeon", why: "You are 77 places behind.", next: "Do something useful." }] };

test("the plan: invented figures and promises are refused, the rest is kept", () => {
  const facts = researchFacts(biz(), "clinic", [result("spine surgeon", null), result("neurosurgeon", 4)]);
  const plan = checkPlan(good, facts, true, "now")!;
  assert.deepEqual(plan.actions.map((a) => a.title), ["List spine surgery"]);
  assert.deepEqual(plan.keywords.map((k) => [k.phrase, k.service?.name]), [["spine surgeon", "Spine surgery"]], "77 is in none of the facts");
  assert.equal(checkPlan({ ...good, summary: "You are 55 percent less visible than every business around you." }, facts, true), null);
  assert.equal(checkPlan({ ...good, headline: "We guarantee you will rank first" }, facts, true), null);
  assert.equal(checkPlan({}, facts, true), null);
  const cure = { ...good, keywords: [{ ...good.keywords[0], service: { name: "Spine surgery", description: "The best doctor in town, with a guaranteed cure for back pain." } }] };
  assert.equal(checkPlan(cure, facts, true)!.keywords[0]?.service, undefined);
});

test("Claude is told counts only, and nothing that names another business", () => {
  const facts = researchFacts(biz(), "clinic", [{ ...result("spine surgeon", null, { category: { same: 2, of: 9 } }), list: [{ name: "Rival Hospital" }] } as KeywordResult]);
  assert.doesNotMatch(JSON.stringify(facts), /Rival/);
  assert.deepEqual(facts.keywords[0], { phrase: "spine surgeon", yourPosition: "not in the first 20", businessesCompared: 10, compared: ["reviews: 8 of 10 are ahead of you, you are ahead of 2"], filedUnderYourGoogleCategory: "2 of 9" });
});

test("one search per keyword; a keyword Google did not answer is reported, never counted as not found", async () => {
  const me = { id: "ChIJme00000001", rating: 4.9, userRatingCount: 20 }, sent: string[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    assert.ok(String(url).endsWith("searchText"), "no details read: the business is in a result");
    const q = JSON.parse(String(init?.body)); sent.push(q.textQuery);
    assert.equal(q.pageSize, 20);
    if (q.textQuery.startsWith("broken")) return new Response(JSON.stringify({ error: { code: 503, status: "UNAVAILABLE" } }), { status: 503 });
    const others = Array.from({ length: 14 }, (_, i) => ({ id: `ChIJother0000${i}`, rating: 4, userRatingCount: 100 }));
    return new Response(JSON.stringify({ places: q.textQuery.startsWith("spine") ? [...others.slice(0, 11), me] : others }), { status: 200 });
  }) as typeof fetch;
  const r = await keywordRanks(me.id, "Pune", ["spine surgeon", "broken", "neurosurgeon"]);
  assert.deepEqual(sent.sort(), ["broken in Pune", "neurosurgeon in Pune", "spine surgeon in Pune"]);
  assert.deepEqual(r.views.map((v) => [v.phrase, v.position, v.list.length]), [["spine surgeon", 12, 10], ["neurosurgeon", null, 10]]);
  assert.deepEqual([r.failed, r.compared], [["broken"], 10], "a business met twice counts once");
});

test("suggestions read only the owner's own website, or search the web when nothing else is known", async () => {
  const sent: any[] = [];
  globalThis.fetch = (async (_: string, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ content: [{ type: "text", text: "Reading." }, { type: "server_tool_use", id: "s", name: "web_fetch", input: {} }, { type: "text", text: '{"about":"A neurosurgeon.","keywords":[{"phrase":"spine surgeon","group":"speciality","why":"Offered."}]}' }], stop_reason: "end_turn" }), { status: 200 });
  }) as typeof fetch;
  assert.equal((await suggestKeywords(biz())).ideas[0].phrase, "spine surgeon");
  await suggestKeywords(biz({ website: "", services: [] }));
  await suggestKeywords(biz({ website: "" }));
  assert.deepEqual(sent.map((s) => s.tools?.[0].name), ["web_fetch", "web_search", undefined]);
  assert.deepEqual(sent[0].tools[0].allowed_domains, ["www.neuro.example"]);
  assert.equal(JSON.parse(sent[0].messages[0].content).website, "https://www.neuro.example/home");
});

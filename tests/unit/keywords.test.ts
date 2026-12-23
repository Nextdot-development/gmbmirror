import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { bandOf, cleanPhrases, closest, currentResults, evidenceOf, gapsOf, MAX_KEYWORDS, rivalsOf, sameKey, searchFor, tally } from "@/lib/keywords";
import { checkIdeas, checkPlan, researchFacts } from "@/lib/keyword-plan";
import { planKeywords, suggestKeywords } from "@/lib/ai";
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
  const raw = { about: "A neurosurgeon.", keywords: [{ phrase: "neurosurgeon in Pune", group: "main", why: "w" }, { phrase: "Neurosurgeon", group: "main" }, { phrase: "City Neuro Clinic", group: "main" }, { phrase: "best neurosurgeon", group: "local" }, { phrase: "brain tumour surgeon", group: "odd" }, { phrase: "surgeon for brain tumors" }, { phrase: "permanent cure slip disc", group: "need" }, "junk", { phrase: 5 }] };
  assert.deepEqual(checkIdeas(raw, biz())!.ideas.map((i) => [i.phrase, i.group]), [["neurosurgeon", "main"], ["best neurosurgeon", "local"], ["brain tumour surgeon", "speciality"]]);
  assert.equal(checkIdeas({ keywords: [] }, biz()), null);
  assert.equal(checkIdeas("text", biz()), null);
});

const good = { headline: "Strong for one search, unseen for the other", summary: "You are shown for one search. For the other, your profile may not name the service.", actions: [{ title: "List spine surgery", detail: "Add it in the Services section of your profile.", why: "People may not see that you offer it.", keyword: "Spine surgeon", evidence: ["k1.position", "k9.made-up"] }, { title: "Promise results", detail: "Say that a top position is guaranteed.", why: "It sounds good to people.", keyword: "spine surgeon", evidence: ["k1.position"] },
  { title: "Collect more reviews", detail: "Ask every patient after the visit.", why: "More reviews will improve your ranking.", keyword: "spine surgeon", evidence: ["k1.reviews"] }, { title: "Wrong keyword's evidence", detail: "Points to a fact of another keyword.", why: "It should not be shown.", keyword: "neurosurgeon", evidence: ["k1.position"] }],
  keywords: [{ phrase: "spine surgeon", why: "Your profile may not name this service.", next: "Add spine surgery as a service.", service: { name: "Spine surgery", description: "Consultation and surgery for back and neck problems." } }, { phrase: "neurosurgeon", why: "You are 77 places behind.", next: "Do something useful." }] };

test("the plan: invented figures and promises are refused, the rest is kept", () => {
  const facts = researchFacts(biz(), "clinic", [result("spine surgeon", null), result("neurosurgeon", 4)]);
  const plan = checkPlan(good, facts, true, "now")!;
  assert.deepEqual(plan.actions.map((a) => [a.title, a.keyword, a.evidence]), [["List spine surgery", "spine surgeon", ["Not in the 20 results Google returned for “spine surgeon”."]]], "only actions with evidence of their own keyword, and the evidence is our sentence");
  assert.deepEqual(plan.keywords.map((k) => [k.phrase, k.service?.name]), [["spine surgeon", "Spine surgery"]], "77 is in none of the facts");
  assert.equal(checkPlan({ ...good, summary: "You are 55 percent less visible than every business around you." }, facts, true), null);
  assert.equal(checkPlan({ ...good, headline: "We guarantee you will rank first" }, facts, true), null);
  assert.equal(checkPlan({}, facts, true), null);
  for (const claim of ["Reviews are a ranking factor for this search in your city.", "Google prefers clinics with more photos in this search.", "Adding services will move you to a higher position in a month."])
    assert.equal(checkPlan({ ...good, summary: claim }, facts, true), null, claim);
  assert.ok(checkPlan({ ...good, summary: "Nothing here explains your position. Your category may play a part, but that cannot be confirmed." }, facts, true));
  const cure = { ...good, keywords: [{ ...good.keywords[0], service: { name: "Spine surgery", description: "The best doctor in town, with a guaranteed cure for back pain." } }] };
  assert.equal(checkPlan(cure, facts, true)!.keywords[0]?.service, undefined);
});

test("Claude is told counts only, and nothing that names another business", () => {
  const facts = researchFacts(biz(), "clinic", [{ ...result("spine surgeon", null, { category: { same: 2, of: 9 } }), list: [{ name: "Rival Hospital" }] } as KeywordResult]);
  assert.doesNotMatch(JSON.stringify(facts), /Rival/);
  assert.doesNotMatch(JSON.stringify(facts), /City Neuro/, "not even the owner's name: the plan does not need it");
  assert.deepEqual(facts.keywords[0].evidence.map((e) => e.text), ["Not in the 20 results Google returned for “spine surgeon”.", "8 of 10 businesses in the top 10 have more reviews.", "2 of 9 other businesses in the top 10 have the same main Google category as you."]);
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
  assert.deepEqual([r.failed, r.compared, r.repeated], [["broken"], 10, 10], "a business met twice counts once");
  assert.deepEqual(r.views.map((v) => v.returned), [12, 14]);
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

test("the same search in other words, spelling or number is one keyword", () => {
  assert.equal(sameKey("Brain tumour surgeons"), sameKey("surgeon for brain tumor"));
  assert.notEqual(sameKey("spine surgeon"), sameKey("best spine surgeon"));
  assert.notEqual(sameKey("दंत चिकित्सक"), sameKey("हड्डी रोग"));
  assert.deepEqual(cleanPhrases(["spine surgeon", "spine surgeons near me"]), ["spine surgeon"]);
});

test("only the businesses above the owner explain a position", async () => {
  const place = (id: string, n: number) => ({ id, rating: 4, userRatingCount: n });
  globalThis.fetch = (async () => new Response(JSON.stringify({ places: [place("ChIJa00000001", 500), place("ChIJb00000001", 5), place("ChIJme00000001", 50), ...[1, 2, 3, 4, 5].map((i) => place(`ChIJz0000000${i}`, 900))] }), { status: 200 })) as typeof fetch;
  const [v] = (await keywordRanks("ChIJme00000001", "Pune", ["spine surgeon"])).views;
  assert.deepEqual([v.position, v.returned], [3, 8]);
  const reviews = (m: { metric: string; ahead: number; known: number }[]) => { const x = m.find((y) => y.metric === "reviews")!; return [x.ahead, x.known]; };
  assert.deepEqual([reviews(v.metrics), reviews(rivalsOf(v).metrics)], [[6, 7], [1, 2]], "the five below the owner are not counted");
  assert.equal(evidenceOf(v, 1, { services: ["Knee care"], description: "" }).map((e) => e.text).join(" "),
    "Position 3 of 8 results for “spine surgeon”. No business above you has a higher rating (2 compared). 1 of 2 businesses above you has more reviews. No business above you shows a website that you do not (2 compared). No business above you shows a phone number that you do not (2 compared). No business above you shows opening hours that you do not (2 compared). None of the services saved in GMBmirror mentions “spine surgeon”. Your Google profile has no description.");
  // Services saved in GMBmirror are not the Google profile's own list, which is not read here: the text must not suggest it is.
  assert.equal(evidenceOf(v, 1, {}).find((e) => e.id === "k1.services")?.text, "No services are saved in GMBmirror. The services on your Google profile were not checked.");
});

test("the most realistic keyword is the one nearest the top 3; without one, none is named", () => {
  assert.equal(closest([result("a", 18), result("b", 5), result("c", 2), result("d", null)]), "b");
  assert.equal(closest([result("c", 2), result("d", null)]), undefined);
});

test("a service in other words is not reported as missing", () => {
  const missing = (phrase: string, services: string[]) => evidenceOf(result(phrase, 4), 1, { services }).some((e) => e.id === "k1.services");
  assert.equal(missing("neurosurgeon", ["Neurosurgery"]), false);
  assert.equal(missing("spine surgeon", ["Spinal care"]), false);
  assert.equal(missing("spine surgeon", ["Knee surgery"]), true, "surgeon alone does not name the speciality");
  assert.equal(missing("slip disc treatment", ["Neurosurgery"]), true);
});

/* ---------- Claude failing ---------- */

const facts = () => researchFacts(biz(), "clinic", [result("spine surgeon", null), result("neurosurgeon", 4)]);
const reply = (text: string, stop = "end_turn") => new Response(JSON.stringify({ content: text ? [{ type: "text", text }] : [], stop_reason: stop }), { status: 200 });
function claudeAnswers(...answers: (() => Response | Error)[]) {
  const sent: any[] = [];
  process.env.ANTHROPIC_API_KEY = "sk-secret-value";
  process.env.AI_RETRY_DELAY_MS = "1";
  globalThis.fetch = (async (_: string, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body)));
    const a = answers[Math.min(sent.length, answers.length) - 1]();
    if (a instanceof Error) throw a;
    return a;
  }) as typeof fetch;
  return sent;
}
const status = (n: number) => () => new Response(JSON.stringify({ error: { message: "sk-secret-value refused" } }), { status: n });

test("Claude failing: a clear message, at most one retry, and never the key", async () => {
  const timeout = () => Object.assign(new Error("timed out"), { name: "TimeoutError" });
  for (const [name, answer, message, requests] of [
    ["rate limit", status(429), /rate limiting/, 2],
    ["server error", status(529), /having problems \(529\)/, 2],
    ["wrong key", status(401), /rejected the API key/, 1],
    ["timeout", timeout, /did not answer within/, 1],
    ["not JSON", () => reply("I cannot do that."), /did not pass our checks/, 1],
    ["wrong shape", () => reply('{"headline":5}'), /did not pass our checks/, 1],
    ["cut off", () => reply('{"headline":"x', "max_tokens"), /cut off/, 1],
    ["refusal", () => reply("", "refusal"), /declined/, 1],
    ["not even HTTP JSON", () => new Response("<html>", { status: 200 }), /could not be read/, 1],
  ] as const) {
    const sent = claudeAnswers(answer);
    await assert.rejects(planKeywords(biz(), facts()), (e: Error) => { assert.match(e.message, message, name); assert.doesNotMatch(e.message, /sk-secret/); return true; });
    assert.equal(sent.length, requests, name);
  }
});

test("a short rate limit is waited out once and the plan still arrives", async () => {
  claudeAnswers(status(429), () => reply(JSON.stringify(good)));
  assert.equal((await planKeywords(biz(), facts())).actions.length, 1);
});

test("when web tools are not allowed for the account, suggestions use the saved details", async () => {
  const sent = claudeAnswers(status(400), () => reply('{"about":"A neurosurgeon.","keywords":[{"phrase":"spine surgeon","group":"speciality","why":"In your services."}]}'));
  assert.equal((await suggestKeywords(biz())).ideas.length, 1);
  assert.deepEqual(sent.map((s) => Boolean(s.tools)), [true, false]);
});

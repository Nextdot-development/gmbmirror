import { z } from "zod";
import { riskyAdvice } from "./growth";
import { closest, evidenceOf, MAX_IDEAS, norm, rivalsOf, sameKey, TOP, type KeywordIdeas } from "./keywords";
import { medicalWarnings } from "./medical";
import type { Business, KeywordPlan, KeywordResult } from "./types";

/** What Claude is told for keyword research, and the checks its answers must pass before they are shown or saved. Pure functions. */

/* ---------------- the searches Claude suggests ---------------- */

const idea = z.object({ phrase: z.string().trim().min(3).max(60), group: z.enum(["main", "speciality", "need", "local"]).catch("speciality"), why: z.string().trim().max(160).catch("") });
const ideasSchema = z.object({ about: z.string().trim().max(240).catch(""), keywords: z.array(z.unknown()).min(1) });

/** Claude's suggestions, or null when none is usable. Left out: repeats, the business's own name, and cure or price claims. "Best" is allowed: it is what people type, not what the owner says. */
export function checkIdeas(raw: unknown, b: Pick<Business, "name" | "type" | "location">): KeywordIdeas | null {
  const r = ideasSchema.safeParse(raw);
  if (!r.success) return null;
  const seen = new Set<string>();
  const ideas = r.data.keywords.flatMap((k) => {
    const one = idea.safeParse(k);
    if (!one.success) return [];
    // The city is added when Google is searched, so the phrase is kept without it.
    const city = b.location.split(",")[0].trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const phrase = one.data.phrase.replace(new RegExp(`\\s*\\b(in|near)?\\s*${city}\\s*$`, "i"), "").trim() || one.data.phrase;
    if (phrase.length < 3 || seen.has(sameKey(phrase)) || norm(phrase).includes(norm(b.name))) return [];
    const plain = phrase.replace(/\b(best|top|leading|famous|no\.? ?1|number one)\b/gi, "");
    if (b.type === "healthcare" && medicalWarnings(plain).length) return [];
    seen.add(sameKey(phrase));
    return [{ ...one.data, phrase }];
  }).slice(0, MAX_IDEAS);
  return ideas.length ? { about: r.data.about, ideas } : null;
}

/* ---------------- the plan for the results ---------------- */

/** The owner's own details and counts. No names, ratings or review numbers of other businesses, because the answer is saved. */
export function researchFacts(b: Business, kind: string, results: KeywordResult[], profile?: { category?: string; description?: string }, repeated?: number) {
  const own = { services: b.services, ...(profile ? { description: profile.description ?? "" } : {}) };
  return {
    business: { kind, city: b.location, services: b.services ?? [], website: b.website ? "yes" : "none", ...(profile?.category ? { googleCategory: profile.category } : {}), ...(profile ? { googleDescription: profile.description || "none" } : {}) },
    ...(closest(results) ? { closestToTop3: closest(results) } : {}),
    ...(repeated !== undefined ? { businessesAboveYouForSeveralKeywords: repeated } : {}),
    keywords: results.map((k, i) => ({ phrase: k.phrase, businessesAbove: k.position === null || k.position > TOP ? "all of the top 10" : rivalsOf(k).count, evidence: evidenceOf(k, i + 1, own) })),
  };
}

const planSchema = z.object({
  headline: z.string().trim().min(8).max(120),
  summary: z.string().trim().min(30).max(600),
  actions: z.array(z.unknown()).max(10),
  keywords: z.array(z.object({
    phrase: z.string().trim(), why: z.string().trim().min(10).max(320), next: z.string().trim().min(10).max(320),
    service: z.object({ name: z.string().trim().min(3).max(58), description: z.string().trim().min(20).max(300) }).nullish().catch(null),
  })).max(20),
});
const actionSchema = z.object({ title: z.string().trim().min(4).max(90), detail: z.string().trim().min(15).max(360), why: z.string().trim().min(10).max(300), keyword: z.string().trim(), evidence: z.array(z.string()).min(1) });

/** States as certain what Google does not publish: "more reviews will improve your ranking", "a ranking factor". */
const CERTAIN = /\branking (factor|signal)s?\b|\bgoogle (prefers|rewards|favou?rs|ranks|prioriti[sz]es|penali[sz]es)\b|\b(will|going to|sure to)\b[^.!?]{0,50}\b(rank|ranking|position|visibility|top \d+|higher)\b|\b(more|higher|better)\b[^.!?]{0,30}\b(improves?|boosts?|raises?|increases?)\b[^.!?]{0,20}\b(rank|ranking|position|visibility)\b/i;

const numbers = (t: string) => t.match(/\d+(?:\.\d+)?/g) ?? [];

/**
 * Claude's plan, or null when it cannot be trusted: a figure in its explanation that is not in the facts, a promise, or
 * nothing usable. A single keyword or action that breaks a rule is left out.
 */
export function checkPlan(raw: unknown, facts: ReturnType<typeof researchFacts>, healthcare: boolean, at = new Date().toISOString()): KeywordPlan | null {
  const r = planSchema.safeParse(raw);
  if (!r.success) return null;
  const known = new Set([...numbers(JSON.stringify(facts)), "3", "4", String(TOP), String(facts.keywords.length)].map(Number));
  for (let i = 0; i <= facts.keywords.length; i++) known.add(i);
  const invented = (t: string) => numbers(t).some((n) => !known.has(Number(n)));
  // The owner's own keywords may hold words such as "best doctor"; naming the search is not advertising with it.
  const bare = (t: string) => facts.keywords.reduce((x, k) => x.split(k.phrase).join("this search"), t);
  const risky = (title: string, ...steps: string[]) => riskyAdvice({ title: bare(title), why: "", benefit: "", steps: steps.map(bare) }, healthcare) || [title, ...steps].some((t) => CERTAIN.test(t));
  if (invented(`${r.data.headline} ${r.data.summary}`) || risky(r.data.headline, r.data.summary)) return null;
  const actions = r.data.actions.flatMap((x) => {
    const a = actionSchema.safeParse(x).data, k = a && facts.keywords.find((f) => norm(f.phrase) === norm(a.keyword));
    // Evidence is looked up by id among the facts of that keyword. An action without any is not shown.
    const evidence = k ? k.evidence.filter((e) => a.evidence.includes(e.id)).map((e) => e.text).slice(0, 3) : [];
    return !a || !k || !evidence.length || invented(a.why) || risky(a.title, a.detail, a.why) ? [] : [{ title: a.title, detail: a.detail, why: a.why, keyword: k.phrase, evidence }];
  }).slice(0, 3);
  if (!actions.length) return null;
  const keywords = facts.keywords.flatMap((f) => {
    const k = r.data.keywords.find((x) => norm(x.phrase) === norm(f.phrase));
    if (!k || invented(k.why) || risky(k.why, k.next)) return [];
    const s = k.service && !CERTAIN.test(k.service.description) && !riskyAdvice({ title: k.service.name, why: "", benefit: "", steps: [k.service.description] }, healthcare) && !(healthcare && medicalWarnings(`${k.service.name}. ${k.service.description}`).length) ? k.service : undefined;
    return [{ phrase: f.phrase, why: k.why, next: k.next, ...(s ? { service: s } : {}) }];
  });
  return { at, headline: r.data.headline, summary: r.data.summary, actions, keywords };
}

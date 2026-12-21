import { z } from "zod";
import { riskyAdvice } from "./growth";
import { DEPTH, MAX_IDEAS, norm, TOP, type KeywordIdeas } from "./keywords";
import { medicalWarnings } from "./medical";
import type { Business, KeywordPlan, KeywordResult } from "./types";

/** What Claude is told for keyword research, and the checks its answers must pass before they are shown or saved. Pure functions. */

/* ---------------- the searches Claude suggests ---------------- */

const idea = z.object({ phrase: z.string().trim().min(3).max(60), group: z.enum(["main", "speciality", "need"]).catch("speciality"), why: z.string().trim().max(160).catch("") });
const ideasSchema = z.object({ about: z.string().trim().max(240).catch(""), keywords: z.array(z.unknown()).min(1) });

/** Claude's suggestions, or null when none is usable. Left out: repeats, the business's own name, and wording medical advertising rules do not allow. */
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
    if (phrase.length < 3 || seen.has(norm(phrase)) || norm(phrase).includes(norm(b.name))) return [];
    if (b.type === "healthcare" && (/\b(best|top|no\.? ?1|number one|cheap(est)?|famous)\b/i.test(phrase) || medicalWarnings(phrase).length)) return [];
    seen.add(norm(phrase));
    return [{ ...one.data, phrase }];
  }).slice(0, MAX_IDEAS);
  return ideas.length ? { about: r.data.about, ideas } : null;
}

/* ---------------- the plan for the results ---------------- */

/** The owner's own details and counts. No names, ratings or review numbers of other businesses, because the answer is saved. */
export function researchFacts(b: Business, kind: string, results: KeywordResult[], profile?: { category?: string; description?: string }) {
  return {
    business: { name: b.name, kind, city: b.location, services: b.services ?? [], website: b.website ? "yes" : "none", ...(profile?.category ? { googleCategory: profile.category } : {}), ...(profile ? { googleDescription: profile.description || "none" } : {}) },
    keywords: results.map((k) => ({
      phrase: k.phrase,
      yourPosition: k.position ?? `not in the first ${DEPTH}`,
      businessesCompared: k.compared,
      compared: k.metrics.filter((m) => m.known).map((m) => `${m.metric}: ${m.ahead} of ${m.known} are ahead of you, you are ahead of ${m.behind}`),
      ...(k.category ? { filedUnderYourGoogleCategory: `${k.category.same} of ${k.category.of}` } : {}),
    })),
  };
}

const planSchema = z.object({
  headline: z.string().trim().min(8).max(120),
  summary: z.string().trim().min(30).max(600),
  actions: z.array(z.object({ title: z.string().trim().min(4).max(90), detail: z.string().trim().min(15).max(360) })).min(1).max(5),
  keywords: z.array(z.object({
    phrase: z.string().trim(), why: z.string().trim().min(10).max(320), next: z.string().trim().min(10).max(320),
    service: z.object({ name: z.string().trim().min(3).max(58), description: z.string().trim().min(20).max(300) }).nullish().catch(null),
  })).max(20),
});

const numbers = (t: string) => t.match(/\d+(?:\.\d+)?/g) ?? [];

/**
 * Claude's plan, or null when it cannot be trusted: a figure in its explanation that is not in the facts, a promise, or
 * nothing usable. A single keyword or action that breaks a rule is left out.
 */
export function checkPlan(raw: unknown, facts: ReturnType<typeof researchFacts>, healthcare: boolean, at = new Date().toISOString()): KeywordPlan | null {
  const r = planSchema.safeParse(raw);
  if (!r.success) return null;
  const known = new Set([...numbers(JSON.stringify(facts)), "3", String(TOP), String(DEPTH), String(facts.keywords.length)].map(Number));
  for (let i = 0; i <= facts.keywords.length; i++) known.add(i);
  const invented = (t: string) => numbers(t).some((n) => !known.has(Number(n)));
  const risky = (title: string, ...steps: string[]) => riskyAdvice({ title, why: "", benefit: "", steps }, healthcare);
  if (invented(`${r.data.headline} ${r.data.summary}`) || risky(r.data.headline, r.data.summary)) return null;
  const actions = r.data.actions.filter((a) => !risky(a.title, a.detail)).slice(0, 3);
  if (!actions.length) return null;
  const keywords = facts.keywords.flatMap((f) => {
    const k = r.data.keywords.find((x) => norm(x.phrase) === norm(f.phrase));
    if (!k || invented(k.why) || risky(k.why, k.next)) return [];
    const s = k.service && !risky(k.service.name, k.service.description) && !(healthcare && medicalWarnings(`${k.service.name}. ${k.service.description}`).length) ? k.service : undefined;
    return [{ phrase: f.phrase, why: k.why, next: k.next, ...(s ? { service: s } : {}) }];
  });
  return { at, headline: r.data.headline, summary: r.data.summary, actions, keywords };
}

import type { Business, CompetitorMetric, CompetitorSnapshot, KeywordResult } from "./types";

/**
 * Keyword competitor research: which searches the business should be found for, where it stands in each, and what to do.
 * Pure functions, also used in the browser. Positions and counts come from Google Places results; Claude suggests the
 * searches and explains the counts (keyword-plan.ts).
 */

export const MAX_KEYWORDS = 8;
export const MAX_IDEAS = 12;
/** Results read per search. A business further down counts as not found. */
export const DEPTH = 20;
/** The businesses the owner is compared with in each search. */
export const TOP = 10;

export const norm = (t: string) => t.toLowerCase().replace(/\s+/g, " ").trim();

/** The words that carry the meaning, in one spelling: "Brain tumour surgeons" and "surgeon for brain tumor" are the same search. */
export const keyWords = (t: string) =>
  norm(t).replace(/tumour/g, "tumor").replace(/paediatric/g, "pediatric").replace(/orthopaedic/g, "orthopedic").replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ").split(/\s+/)
    .filter((w) => w && !/^(in|near|me|by|for|the|a|an|of|and)$/.test(w)).map((w) => (w.length > 3 && /[^s]s$/.test(w) ? w.slice(0, -1) : w));
export const sameKey = (t: string) => [...new Set(keyWords(t))].sort().join(" ") || norm(t);

/** Typed or chosen phrases: tidied, without repeats, at most MAX_KEYWORDS. */
export function cleanPhrases(list: string[]): string[] {
  const seen = new Set<string>();
  return list.map((p) => p.replace(/\s+/g, " ").trim().slice(0, 80)).filter((p) => p.length >= 2 && !seen.has(sameKey(p)) && seen.add(sameKey(p))).slice(0, MAX_KEYWORDS);
}

/** What is searched on Google: the phrase in the owner's city. "near me" has no meaning in a search made by a server. */
export function searchFor(phrase: string, city: string): string {
  const p = phrase.replace(/\bnear (me|by)\b|\bnearby\b/gi, " ").replace(/\s+/g, " ").trim() || phrase;
  return norm(p).includes(norm(city)) ? p : `${p} in ${city}`;
}

/** Names the research of one city, so results for another city are never shown as current. */
export const researchQuery = (b: Pick<Business, "location">) => `your keywords in ${b.location}`;

export type Band = "top3" | "top10" | "low" | "missing";
export const bandOf = (position: number | null): Band => (position === null ? "missing" : position <= 3 ? "top3" : position <= TOP ? "top10" : "low");

/** How many of the keywords are in the top 3, the top 10 (including the top 3), lower down, and not found. */
export function tally(list: Pick<KeywordResult, "position">[]) {
  const n = (b: Band) => list.filter((k) => bandOf(k.position) === b).length;
  return { total: list.length, top3: n("top3"), top10: n("top3") + n("top10"), low: n("low"), missing: n("missing") };
}

/** The results for phrases the owner still has, in the owner's order. */
export const currentResults = (snap: CompetitorSnapshot | undefined, phrases: string[]): KeywordResult[] =>
  phrases.flatMap((p) => snap?.keywords?.find((k) => norm(k.phrase) === norm(p)) ?? []);

/** The owner's position for the phrase in the check before, or undefined when it was not checked. */
export const positionBefore = (older: CompetitorSnapshot | undefined, phrase: string) => older?.keywords?.find((k) => norm(k.phrase) === norm(phrase))?.position;

export type KeywordGroup = "main" | "speciality" | "need" | "local";
export type KeywordIdea = { phrase: string; group: KeywordGroup; why: string };
export type KeywordIdeas = { about: string; ideas: KeywordIdea[] };

const FEWER: Record<string, string> = { rating: "a higher rating", reviews: "more reviews", photos: "more photos", website: "a website listed", phone: "a phone number listed", hours: "opening hours listed" };

/** The counts that explain a position: the businesses above the owner, or the first 10 when the owner is not among them. */
export const rivalsOf = (r: KeywordResult) => ({ metrics: r.position === 1 ? [] : (r.above ?? r.metrics), count: r.position === null || r.position > TOP ? r.compared : r.position - 1 });

/** The keyword closest to the top 3 without being in it: the most realistic one to improve. */
export const closest = (list: KeywordResult[]) =>
  list.filter((k) => k.position !== null && k.position > 3).sort((a, b) => a.position! - b.position!)[0]?.phrase;

const NONE: Record<string, string> = { rating: "has a higher rating", reviews: "has more reviews", photos: "has more photos", website: "shows a website that you do not", phone: "shows a phone number that you do not", hours: "shows opening hours that you do not" };

const GENERIC = /^(best|top|doctor|dr|surgeon|surgery|specialist|treatment|clinic|hospital|centre|center|care|service|shop|store|expert)$/;
/** Neurosurgery and neurosurgeon, spine and spinal: the same start. Loose on purpose, so "does not mention" is said only when it is true. */
function related(a: string, b: string): boolean {
  let n = 0;
  while (n < a.length && a[n] === b[n]) n++;
  return a === b || (n >= 4 && n >= Math.min(a.length, b.length) * 0.6);
}

export type Evidence = { id: string; text: string };

/**
 * What is known about one keyword, as sentences built from the counts. Claude is given these and points to them by id, so
 * the evidence shown to the owner is always ours. The text of the website is not known here, so nothing is said about it.
 */
export function evidenceOf(r: KeywordResult, n: number, own: { services?: string[]; description?: string }): Evidence[] {
  const { metrics, count } = rivalsOf(r), who = r.position !== null && r.position <= TOP ? "above you" : "in the top 10", out: Evidence[] = [];
  const add = (id: string, text: string) => out.push({ id: `k${n}.${id}`, text });
  const total = r.returned ?? DEPTH;
  add("position", r.position ? `Position ${r.position} of ${total} results for “${r.phrase}”.` : `Not in the ${total} results Google returned for “${r.phrase}”.`);
  if (count) for (const m of metrics.filter((x) => x.known))
    add(m.metric, m.ahead ? `${m.ahead} of ${m.known} businesses ${who} ${m.ahead === 1 ? NONE[m.metric] : `have ${FEWER[m.metric]}`}.` : `No business ${who} ${NONE[m.metric]} (${m.known} compared).`);
  if (r.category?.of) add("category", `${r.category.same} of ${r.category.of} other businesses in the top 10 have the same main Google category as you.`);
  const topic = keyWords(r.phrase).filter((w) => !GENERIC.test(w)), words = topic.length ? topic : keyWords(r.phrase);
  const shares = (t: string) => keyWords(t).some((x) => words.some((w) => related(x, w)));
  if (!own.services?.length) add("services", "No services are saved in GMBmirror. The services on your Google profile were not checked.");
  else if (!own.services.some(shares)) add("services", `None of the services saved in GMBmirror mentions “${r.phrase}”.`);
  if (own.description !== undefined && !shares(own.description)) add("description", own.description ? `Your Google description does not mention “${r.phrase}”.` : "Your Google profile has no description.");
  return out;
}

/** "8 of 10 have more reviews": only where at least half of the businesses compared are ahead. */
export const gapsOf = (metrics: CompetitorMetric[]) =>
  metrics.filter((m) => m.known && m.ahead * 2 >= m.known).sort((a, b) => b.ahead / b.known - a.ahead / a.known).map((m) => ({ metric: m.metric, ahead: m.ahead, known: m.known, text: `${m.ahead} of ${m.known} ${m.ahead === 1 ? NONE[m.metric] : `have ${FEWER[m.metric]}`}` }));

/** The businesses Google shows above the owner in the first 10. */
export const rivalsAbove = <P extends { id: string }>(v: { position: number | null; list: P[]; you: { id: string } }): P[] =>
  v.list.slice(0, v.position ? v.position - 1 : TOP).filter((p) => p.id !== v.you.id);

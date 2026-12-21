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

/** Typed or chosen phrases: tidied, without repeats, at most MAX_KEYWORDS. */
export function cleanPhrases(list: string[]): string[] {
  const seen = new Set<string>();
  return list.map((p) => p.replace(/\s+/g, " ").trim().slice(0, 80)).filter((p) => p.length >= 2 && !seen.has(norm(p)) && seen.add(norm(p))).slice(0, MAX_KEYWORDS);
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

export type KeywordGroup = "main" | "speciality" | "need";
export type KeywordIdea = { phrase: string; group: KeywordGroup; why: string };
export type KeywordIdeas = { about: string; ideas: KeywordIdea[] };

const FEWER: Record<string, string> = { rating: "a higher rating", reviews: "more reviews", photos: "more photos", website: "a website listed", phone: "a phone number listed", hours: "opening hours listed" };

/** "8 of 10 have more reviews": only where at least half of the businesses compared are ahead. */
export const gapsOf = (metrics: CompetitorMetric[]) =>
  metrics.filter((m) => m.known && m.ahead * 2 >= m.known).sort((a, b) => b.ahead / b.known - a.ahead / a.known).map((m) => ({ metric: m.metric, ahead: m.ahead, known: m.known, text: `${m.ahead} of ${m.known} have ${FEWER[m.metric]}` }));

import { z } from "zod";
import { averagePosition, failedCount, foundCount, gridPattern, leaderMovement, measuredCount, overlap, top3Count, type GridPattern } from "./grid";
import { riskyAdvice } from "./growth";
import { medicalWarnings } from "./medical";
import type { AuditRecord, Business, CompetitorSnapshot, GridScan, ScanReading } from "./types";

/**
 * What Claude is told about one grid scan. The pattern is worked out in code (gridPattern); Claude only interprets it, and its answer is
 * checked against the same facts before it is saved. Pure functions, unit tested.
 */

type Zone = GridPattern["centre"];

const letter = (i: number) => `Competitor ${String.fromCharCode(65 + i)}`;
const AUDIT_MAX: Record<string, [string, number]> = {
  rating: ["rating", 15], reviews: ["number of reviews", 20], photos: ["photos", 15], hours: ["opening hours", 15],
  website: ["website", 10], phone: ["phone", 10], category: ["primary category", 5],
};

/** Everything Claude is told: our own counts and the owner's own details. No competitor names, no coordinates. */
export function scanFacts(b: Pick<Business, "name" | "location" | "services" | "keywords">, kind: string, scan: GridScan, more: { previous?: GridScan; audit?: AuditRecord; comparison?: CompetitorSnapshot; scanned?: string[] } = {}) {
  const p = gridPattern(scan);
  const say = (z: Zone) => `in the results at ${z.found} of ${z.measured}, top 3 at ${z.top3}`;
  const both = more.previous ? overlap(scan, more.previous) : undefined;
  const moves = leaderMovement(scan, more.previous);
  return {
    business: { name: b.name, kind, city: b.location, services: b.services ?? [], trackedPhrases: b.keywords ?? [] },
    scan: {
      phrase: scan.keyword,
      pointsMeasured: measuredCount(scan), pointsGoogleDidNotAnswer: failedCount(scan),
      inResultsAt: foundCount(scan), top3At: top3Count(scan), averagePositionWhereFound: averagePosition(scan),
      atTheBusiness: say(p.centre), nearestPoints: say(p.near), outerPoints: say(p.far),
      north: say(p.sides.north), south: say(p.sides.south), east: say(p.sides.east), west: say(p.sides.west),
    },
    competitors: (scan.leaders ?? []).map((l, i) => ({
      who: letter(i), top3At: l.top3, listedAt: l.found, averagePosition: l.avg, ...(moves ? { sinceLastScan: moves.moves[i].change } : {}),
    })),
    competitorsListedAtEveryPoint: p.everywhere,
    previousScan: both?.points
      ? { pointsCompared: both.points, inResultsAt: foundCount(both.before), top3At: top3Count(both.before), averagePositionWhereFound: averagePosition(both.before) }
      : "none",
    profileAudit: more.audit?.items
      ? Object.entries(AUDIT_MAX).filter(([k]) => more.audit!.items![k] !== undefined).map(([k, [label, max]]) => `${label}: ${more.audit!.items![k]} of ${max} points`)
      : "not run",
    categoryComparison: more.comparison
      ? more.comparison.metrics.map((m) => `${m.metric}: ${m.ahead} of ${m.known} competitors ahead of the owner, ${m.behind} behind`)
      : "not run",
    phrasesAlreadyScanned: more.scanned ?? [],
  };
}

const schema = z.object({
  headline: z.string().trim().min(8).max(110),
  meaning: z.string().trim().min(40).max(600),
  actions: z.array(z.object({ title: z.string().trim().min(4).max(90), detail: z.string().trim().min(15).max(320) })).min(1).max(4),
  phrases: z.array(z.object({ phrase: z.string().trim().min(3).max(60), why: z.string().trim().min(5).max(180) })).max(4).default([]),
});

const numbers = (t: string) => t.match(/\d+(?:\.\d+)?/g) ?? [];

/**
 * Claude's answer, or null when it cannot be trusted: a figure in the headline or explanation that is not in the facts,
 * a promise of results, or no usable action. Single unsafe actions and phrases are left out.
 */
export function checkReading(raw: unknown, facts: ReturnType<typeof scanFacts>, healthcare: boolean, at = new Date().toISOString()): ScanReading | null {
  const r = schema.safeParse(raw);
  if (!r.success) return null;
  const { headline, meaning } = r.data;
  // 3, 20: "top 3" and the longest result list.
  const known = new Set([...numbers(JSON.stringify(facts)), "3", "20"].map(Number));
  if (numbers(`${headline} ${meaning}`).some((n) => !known.has(Number(n)))) return null;
  if (riskyAdvice({ title: headline, why: meaning, benefit: "", steps: [] }, false)) return null;
  const actions = r.data.actions.filter((a) => !riskyAdvice({ title: a.title, why: "", benefit: "", steps: [a.detail] }, healthcare)).slice(0, 3);
  if (!actions.length) return null;
  const norm = (t: string) => t.toLowerCase().replace(/\s+/g, " ").trim();
  const seen = new Set([facts.scan.phrase, ...facts.phrasesAlreadyScanned].map(norm));
  const phrases = r.data.phrases.filter((p) => {
    if (seen.has(norm(p.phrase)) || (healthcare && medicalWarnings(p.phrase).length)) return false;
    seen.add(norm(p.phrase));
    return true;
  }).slice(0, 3);
  return { at, headline, meaning, actions, phrases };
}

import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { searchDirectory } from "./ai";
import { checkAiAllowance } from "./ai-usage";
import { afterSearch, datedCheck, DIRECTORIES, searchableDirectories, suggestions, type Compared, type Reference, type Seen } from "./citations";
import { citationLimits, quotaLeft, refundShared, takeShared } from "./ratelimit";
import { db, type Scope } from "./store";
import type { Directory } from "./types";

/** Longer than the slowest search may take (ai.ts stops waiting after 45 seconds). */
const LEASE_MS = 90_000;
export const searchable = () => searchableDirectories(process.env.CITATION_SEARCH);

/** The details an audit used, as a fingerprint: enough to see that they changed, without keeping them. */
const fingerprint = (r: Reference) => createHash("sha256").update(JSON.stringify([r.name, r.address, r.phone, r.website].map((v) => (v ?? "").toLowerCase().replace(/\s+/g, " ").trim()))).digest("hex").slice(0, 16);

/** Counts the searches against every limit, or against none. Returns why not. */
async function reserve(userId: string, n: number): Promise<string | null> {
  const taken: string[] = [];
  for (const { key, limit, what } of citationLimits(userId)) {
    if ((await takeShared(key, limit, n)).ok) { taken.push(key); continue; }
    for (const k of taken) await refundShared(k, n);
    if (!what) return "Citation Audit is very busy today. Try again tomorrow.";
    const { left } = await quotaLeft(key, limit);
    return `You can check ${limit.limit} directories ${what}. This needs ${n}, and ${left} ${left === 1 ? "is" : "are"} left. Choose fewer, or try again later.`;
  }
  return null;
}

/** How many directories the user can still check now. */
export async function checksLeft(userId: string): Promise<number> {
  return Math.min(...(await Promise.all(citationLimits(userId).map(({ key, limit }) => quotaLeft(key, limit)))).map((q) => q.left));
}

export type AuditResult = { error: string } | { failed: Directory[]; seen: Record<string, Seen> };

/**
 * Searches the chosen directories side by side and saves links and comparison results. One audit at a time per location.
 * The place is taken before anything is spent: if it cannot be saved, nothing is searched.
 */
export async function runCitationAudit(scope: Scope, ref: Reference, chosen: Directory[]): Promise<AuditResult> {
  const allowed = searchable(), dirs = chosen.filter((d) => allowed.includes(d));
  if (!dirs.length) return { error: "Searching is switched off for these directories. You can still add your listing links yourself." };
  try { await checkAiAllowance(); } catch (e) { return { error: (e as Error).message }; }

  const token = randomUUID(), details = fingerprint(ref);
  let claimed = false;
  const before = await db.updateCitations(scope, (cur) => {
    claimed = !(cur.running && Date.parse(cur.running.until) > Date.now());
    return claimed ? { ...cur, running: { token, until: new Date(Date.now() + LEASE_MS).toISOString() } } : undefined;
  }).catch((e) => {
    console.error("[citations] could not save:", (e as Error).message);
    return null;
  });
  if (!before) return { error: "Citation Audit could not be saved, so no search was made. Try again later." };
  if (!claimed) return { error: "An audit is already running for this location. Wait a moment and reload the page." };

  const release = () => db.updateCitations(scope, ({ running, ...cur }) => (running?.token === token ? cur : undefined));
  try {
    const full = await reserve(scope.userId, dirs.length);
    if (full) { await release(); return { error: full }; }
    const found = await Promise.all(dirs.map(async (d): Promise<[Directory, Compared[] | null]> => {
      const c = before.directories[d]?.confirmed;
      try {
        return [d, suggestions(ref, await searchDirectory(ref, DIRECTORIES[d].domain, c?.kind === "listing" ? c.url : undefined), d)];
      } catch (e) {
        console.error(`[citations] ${d} search failed:`, (e as Error).message);
        // Refused or unreachable costs nothing. A search that timed out or answered badly may have been charged.
        if (/\(\d{3}\)|Could not reach/.test((e as Error).message)) for (const { key } of citationLimits(scope.userId)) await refundShared(key);
        return [d, null];
      }
    }));
    const at = new Date().toISOString();
    // The owner may have answered meanwhile, so the results are added to the record as it is now.
    const worked = found.some(([, f]) => f);
    await db.updateCitations(scope, ({ running, ...cur }) => {
      const now = { ...cur.directories, ...Object.fromEntries(found.map(([d, f]) => [d, afterSearch(cur.directories[d], f, at, details)])) };
      return {
        ...cur, ...(running && running.token !== token ? { running } : {}), ...(worked ? { details } : {}),
        directories: worked ? Object.fromEntries(Object.entries(now).map(([d, r]) => [d, datedCheck(r, details)])) : now,
      };
    });
    return { failed: found.filter(([, f]) => !f).map(([d]) => d), seen: Object.fromEntries(found.flatMap(([, f]) => (f ?? []).map((c) => [c.url, c.seen]))) };
  } catch (e) {
    await release().catch(() => undefined);
    console.error("[citations] audit failed:", (e as Error).message);
    return { error: "The audit could not be finished. Try again." };
  }
}

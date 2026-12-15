import type { GridLeader, GridPoint, GridScan, LatLng } from "./types";

/**
 * Local visibility grid: 25 points (5x5) around the business, none farther than 3 km from it. Pure functions, unit
 * tested. A position is the place of the business in the list Google Places returns for a search near that point.
 * It is an estimate of local visibility, never a Google Maps ranking and never Google Business Profile data.
 */

/** Every new scan: 5 points a side. 3x3 exists only on older scans. */
export const GRID_SIZE = 5;
export type GridSize = 3 | 5;
/** The farthest any grid point may be from the business. */
export const GRID_MAX_KM = 3;
/** Searches are made for the Indian market, in English. */
export const GRID_LANGUAGE = "en";
export const GRID_REGION = "IN";

/** Scans saved before 5x5 existed have no size: they are 3x3. */
export const gridSize = (s: Pick<GridScan, "size" | "ranks">): GridSize => (s.size ?? (s.ranks.length === 25 ? 5 : 3)) as GridSize;

/* ---------------- geometry ---------------- */

const KM_PER_DEGREE = 111.32;
const rad = (deg: number) => (deg * Math.PI) / 180;

/** Great-circle distance. */
export function distanceKm(a: LatLng, b: LatLng): number {
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 2 * 6371.0088 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** A usable map position: finite, not the (0, 0) placeholder, and not so near a pole that a square grid breaks down. */
export const validPoint = (p?: Partial<LatLng> | null): p is LatLng =>
  Boolean(p) && Number.isFinite(p!.lat) && Number.isFinite(p!.lng) && Math.abs(p!.lat!) <= 85 && Math.abs(p!.lng!) <= 180 && !(p!.lat === 0 && p!.lng === 0);

/**
 * Distance between neighbouring points so that the corners, the farthest points, stay within `maxKm`. The 0.5% margin
 * covers rounding and the Earth not being a perfect sphere.
 */
export const gridSpacingKm = (maxKm = GRID_MAX_KM, size: GridSize = GRID_SIZE) => (maxKm / (((size - 1) / 2) * Math.SQRT2)) * 0.995;

/** The points of a grid, row by row from the north-west. The same centre always gives exactly the same points. */
export function gridPoints(centre: LatLng, maxKm = GRID_MAX_KM, size: GridSize = GRID_SIZE): LatLng[] {
  const km = gridSpacingKm(maxKm, size);
  const dLat = km / KM_PER_DEGREE;
  const dLng = km / (KM_PER_DEGREE * Math.cos(rad(centre.lat)));
  const round = (n: number) => Math.round(n * 1e6) / 1e6;
  return gridOffsets(size).map(({ row, col }) => {
    const lng = centre.lng + col * dLng;
    return { lat: round(centre.lat + row * dLat), lng: round(lng > 180 ? lng - 360 : lng < -180 ? lng + 360 : lng) };
  });
}

const inIndia = (p: LatLng) => p.lat >= 6 && p.lat <= 38 && p.lng >= 68 && p.lng <= 98;

/** "18.5204, 73.8567" as the owner copies it from Google Maps. Never guesses: anything unclear is an error to fix. */
export function parsePoint(text: string): { point: LatLng } | { error: string } {
  const m = text.trim().match(/^\(?\s*(-?\d{1,3}\.\d+)\s*,\s*(-?\d{1,3}\.\d+)\s*\)?$/);
  if (!m) return { error: "Enter the latitude and longitude separated by a comma, for example: 18.5204, 73.8567." };
  if (m[1].split(".")[1].length < 3 || m[2].split(".")[1].length < 3) return { error: "These coordinates are too rough. Use at least 3 digits after each decimal point." };
  const point = { lat: Number(m[1]), lng: Number(m[2]) };
  if (inIndia({ lat: point.lng, lng: point.lat })) return { error: "The latitude and longitude look swapped. Enter the latitude first." };
  if (!validPoint(point) || !inIndia(point)) return { error: "This point is outside India. The grid searches the Indian market, so check the coordinates." };
  return { point };
}

/* ---------------- comparing scans ---------------- */

/** The area a scan covered, in words. Older scans recorded the distance between points instead of a radius. */
export const gridRange = (s: GridScan) => (s.maxKm ? `within ${s.maxKm} km` : `${s.radiusKm} km between points`);

/** Groups the scans that asked the same question of the same API (for lists; see sameSeries for comparing). */
export const seriesKey = (s: GridScan) =>
  [s.keyword.trim().toLowerCase(), s.maxKm ? `max${s.maxKm}` : `step${s.radiusKm}`, gridSize(s), s.source ?? "unknown", s.language ?? "", s.region ?? ""].join("|");

/** The same centre, as far as is still known: coordinates from Google are deleted after 30 days. */
const sameCentre = (a: GridScan, b: GridScan) =>
  a.centre && b.centre ? distanceKm(a.centre, b.centre) <= 0.25 : a.centreSource === b.centreSource;

/**
 * Two scans may be compared only when they measured the same thing in the same way: phrase, area, grid, language,
 * region, centre and API. Older scans did not record which API answered, so they are never compared.
 */
export const sameSeries = (a: GridScan, b: GridScan) => Boolean(a.source) && seriesKey(a) === seriesKey(b) && sameCentre(a, b);

/** The earlier scan of the same series, if any (scans are newest first). */
export const previousOf = (scans: GridScan[], scan: GridScan) => scans.slice(scans.indexOf(scan) + 1).find((s) => sameSeries(s, scan));

/** Whether Google answered at this point. Older scans were saved only when every point answered. */
const answered = (s: Pick<GridScan, "points">, i: number) => s.points?.[i]?.status !== "failed";
/** Points Google answered: the only honest denominator. */
export const measuredCount = (s: Pick<GridScan, "ranks" | "points">) => s.ranks.filter((_, i) => answered(s, i)).length;
export const failedCount = (s: Pick<GridScan, "ranks" | "points">) => s.ranks.length - measuredCount(s);
/** Points where Google answered and the business was not among the results. */
export const notFoundCount = (s: Pick<GridScan, "ranks" | "points">) => s.ranks.filter((r, i) => r === null && answered(s, i)).length;
/** Enough points answered to draw conclusions (recommendations, scores). Below half, the scan is only shown. */
export const conclusive = (s: Pick<GridScan, "ranks" | "points">) => measuredCount(s) * 2 >= s.ranks.length;

/** The positions of two scans at the points both measured, so a failed point never looks like a gain or a loss. */
export function overlap(now: GridScan, before: GridScan): { now: { ranks: (number | null)[] }; before: { ranks: (number | null)[] }; points: number } {
  const both = now.ranks.map((_, i) => i).filter((i) => i < before.ranks.length && answered(now, i) && answered(before, i));
  return { now: { ranks: both.map((i) => now.ranks[i]) }, before: { ranks: both.map((i) => before.ranks[i]) }, points: both.length };
}

/** Average position over the points where the business was found; null when it was found nowhere. */
export function averagePosition(s: Pick<GridScan, "ranks">): number | null {
  const f = s.ranks.filter((r): r is number => r !== null);
  return f.length ? Math.round((f.reduce((a, b) => a + b, 0) / f.length) * 10) / 10 : null;
}

/** Google allows its coordinates to be kept for at most 30 days; a day's margin covers the daily clean-up. */
export const COORDINATE_DAYS = 29;
/**
 * The scans without Google-derived coordinates older than that (positions, counts and times stay). Points around a
 * position the owner confirmed are the owner's own and are kept. undefined: nothing to remove.
 */
export function dropExpiredCoordinates(scans: GridScan[], now = Date.now()): GridScan[] | undefined {
  let changed = false;
  const out = scans.map((s) => {
    if (s.centreSource === "owner" || !s.centre || now - Date.parse(s.at) < COORDINATE_DAYS * 86_400_000) return s;
    changed = true;
    const { centre: _, points, ...rest } = s;
    return { ...rest, points: points?.map(({ lat: _lat, lng: _lng, ...p }): GridPoint => p) };
  });
  return changed ? out : undefined;
}

/** Grid points as row and column offsets from the business, row by row from the north-west; the centre is (0, 0). */
export function gridOffsets(size: GridSize): { row: number; col: number }[] {
  const h = (size - 1) / 2;
  const out: { row: number; col: number }[] = [];
  for (let r = h; r >= -h; r--) for (let c = -h; c <= h; c++) out.push({ row: r, col: c });
  return out;
}

/** The most Google Places requests one scan makes: the listing's map position (when needed), then one search per point. */
export const scanRequests = (size: GridSize = GRID_SIZE) => 1 + size * size;

/**
 * Daily grid allowance per user (all locations together), counted in grid points from saved scans so it survives
 * restarts. Default 500 points: 20 scans. GRID_POINTS_PER_DAY overrides it, from one scan to 750 points: each
 * location keeps its last 30 scans, so a larger allowance could not be counted.
 */
export const gridPointsPerDay = () => {
  const n = Number(process.env.GRID_POINTS_PER_DAY);
  return Number.isFinite(n) && n >= GRID_SIZE ** 2 ? Math.min(Math.floor(n), 750) : 500;
};
export const pointsUsed = (scans: Pick<GridScan, "at" | "ranks">[], now = Date.now()) =>
  scans.filter((s) => now - Date.parse(s.at) < 86_400_000).reduce((n, s) => n + s.ranks.length, 0);

/** When `need` points will fit in the allowance again: each scan's points come back 24 hours after it. undefined: they fit now, or never will. */
export function pointsFreeAt(scans: Pick<GridScan, "at" | "ranks">[], need: number, allowance: number, now = Date.now()): number | undefined {
  const recent = scans.filter((s) => now - Date.parse(s.at) < 86_400_000).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  let used = pointsUsed(recent, now);
  if (used + need <= allowance) return undefined;
  for (const s of recent) {
    used -= s.ranks.length;
    if (used + need <= allowance) return Date.parse(s.at) + 86_400_000;
  }
  return undefined;
}

/**
 * The businesses that appear most in the top 3 across the grid (place IDs only, which Google allows storing),
 * from the result lists every point already returns: no extra Google requests. Up to `limit`, best first.
 */
export function gridLeaders(cells: string[][], ownId: string, limit = 5): GridLeader[] {
  const stat = new Map<string, { top3: number; found: number; sum: number }>();
  for (const list of cells) {
    list.slice(0, 20).forEach((id, i) => {
      if (id === ownId) return;
      const s = stat.get(id) ?? { top3: 0, found: 0, sum: 0 };
      s.found++;
      s.sum += i + 1;
      if (i < 3) s.top3++;
      stat.set(id, s);
    });
  }
  return [...stat.entries()]
    .map(([id, s]) => ({ id, top3: s.top3, found: s.found, avg: Math.round((s.sum / s.found) * 10) / 10 }))
    .sort((a, b) => b.top3 - a.top3 || b.found - a.found || a.avg - b.avg || a.id.localeCompare(b.id))
    .slice(0, limit);
}

export type LeaderMove = { id: string; now: GridLeader; before?: GridLeader; change: "new" | "up" | "down" | "same" };

/**
 * How the leading competitors moved since the previous scan of the same series. `left`: businesses that were in the
 * previous top list and are not now. Only computed when both scans recorded competitors at every point: counts over
 * different points cannot be compared.
 */
export function leaderMovement(latest: GridScan, previous: GridScan | undefined): { moves: LeaderMove[]; left: GridLeader[] } | null {
  if (!latest.leaders || !previous?.leaders || failedCount(latest) || failedCount(previous)) return null;
  const before = new Map(previous.leaders.map((l) => [l.id, l]));
  const moves = latest.leaders.map((now): LeaderMove => {
    const b = before.get(now.id);
    if (!b) return { id: now.id, now, change: "new" };
    const d = now.top3 - b.top3 || b.avg - now.avg;
    return { id: now.id, now, before: b, change: d > 0 ? "up" : d < 0 ? "down" : "same" };
  });
  const nowIds = new Set(latest.leaders.map((l) => l.id));
  return { moves, left: previous.leaders.filter((l) => !nowIds.has(l.id)) };
}

export const top3Count = (s: Pick<GridScan, "ranks">) => s.ranks.filter((r) => r !== null && r <= 3).length;
export const foundCount = (s: Pick<GridScan, "ranks">) => s.ranks.filter((r) => r !== null).length;

/* ---------------- what a scan shows ---------------- */

type Zone = { found: number; top3: number; measured: number };
export type GridPattern = {
  /** strong: top 3 at half the points or more; visible: in the results at half or more; patchy; absent. */
  level: "strong" | "visible" | "patchy" | "absent";
  centre: Zone; near: Zone; far: Zone;
  sides: Record<"north" | "south" | "east" | "west", Zone>;
  /** Leaders listed at every measured point: the phrase is dominated by the same businesses across the area. */
  everywhere: number;
};

export function gridPattern(s: GridScan): GridPattern {
  const at = gridOffsets(gridSize(s));
  const zone = (keep: (o: { row: number; col: number }) => boolean): Zone => {
    const i = at.map((_, n) => n).filter((n) => keep(at[n]) && s.points?.[n]?.status !== "failed");
    const ranks = i.map((n) => s.ranks[n]);
    return { found: foundCount({ ranks }), top3: top3Count({ ranks }), measured: i.length };
  };
  const ring = (o: { row: number; col: number }) => Math.max(Math.abs(o.row), Math.abs(o.col));
  const n = measuredCount(s), found = foundCount(s);
  return {
    level: !found ? "absent" : top3Count(s) * 2 >= n ? "strong" : found * 2 >= n ? "visible" : "patchy",
    centre: zone((o) => ring(o) === 0), near: zone((o) => ring(o) === 1), far: zone((o) => ring(o) >= 2),
    sides: { north: zone((o) => o.row > 0), south: zone((o) => o.row < 0), east: zone((o) => o.col > 0), west: zone((o) => o.col < 0) },
    everywhere: (s.leaders ?? []).filter((l) => l.found === n).length,
  };
}

/** One plain sentence about the scan, from counts only. Shown whether or not Claude has read the scan. */
export function scanHeadline(s: GridScan): string {
  const n = measuredCount(s), found = foundCount(s), p = gridPattern(s);
  if (!n) return "Google did not answer at any point.";
  if (p.level === "absent") return `You were not in the results at any of the ${n} points.`;
  if (p.level === "strong") return `You are in the top 3 at ${top3Count(s)} of ${n} points.`;
  if (p.level === "patchy" && p.centre.found && !p.near.found && !p.far.found) return "You only appear right at your own address.";
  if (p.level === "patchy" && !p.far.found) return "You only appear close to your own address.";
  return `You appear at ${found} of ${n} points, and in the top 3 at ${top3Count(s)}.`;
}

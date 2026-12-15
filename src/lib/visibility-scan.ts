import "server-only";
import { randomUUID } from "node:crypto";
import { currentProfile, live } from "./gbp";
import { GRID_LANGUAGE, GRID_MAX_KM, GRID_REGION, GRID_SIZE, gridPointsPerDay, storedLeaders } from "./grid";
import { CentreNeeded, gridCentre } from "./grid-centre";
import { gridPointsUsed, gridRefusal } from "./grid-server";
import { placesFailure, scanGrid, validPlaceId } from "./places";
import { PlacesBusy } from "./places-guard";
import { recordScan } from "./places-history";
import { claimScanRun, DailyPointsTaken, finishScanRun, type RunEnd } from "./rank-store";
import { gridLimit, hourlyLimitMessage, peekShared, placesBudget, refundShared, takeShared } from "./ratelimit";
import { db, type Scope } from "./store";
import type { GridLeader, ScanFailure, ScanRun } from "./types";

export type ScanOutcome =
  | { ok: true; scanId: string; /** Points Google did not answer. */ failed: number; /** Google's quota was the reason. */ quota: boolean; /** Scans left in the daily allowance. */ left: number; /** Who leads around the owner, with counts: to show now, never to store. */ leaders: GridLeader[] }
  | { ok: false; /** invalid: the request itself cannot be scanned. running: this phrase is being scanned now. */ reason: ScanFailure | "invalid" | "running"; error: string; retryAfterSec?: number };

const no = (reason: Extract<ScanOutcome, { ok: false }>["reason"], error: string, retryAfterSec?: number): ScanOutcome => ({ ok: false, reason, error, ...(retryAfterSec ? { retryAfterSec } : {}) });

/**
 * One visibility grid scan of one location: 25 points, none farther than 3 km from the business. The only way to run a
 * scan, for the owner's button and for background jobs, so every limit and check applies to both.
 *
 * `scope` says whose scan it is and must come from the signed-in user (requireScope) or from the job's own record, never
 * from what a browser sent. The location is checked against that user's list again here.
 *
 * Limits, in order: the user's daily points and hourly searches (looked at), one scan at a time per phrase together
 * with the daily points (taken in one atomic step, so simultaneous scans cannot pass the allowance), the user's hourly
 * Places requests, then the per-minute guard all users share. Nothing is retried; the reason says what to do.
 */
export async function runVisibilityScan(scope: Scope, input: { keyword: string; trigger: ScanRun["trigger"] }): Promise<ScanOutcome> {
  const keyword = input.keyword.trim();
  if (keyword.length < 2 || keyword.length > 80) return no("invalid", "Enter a search phrase of 2 to 80 characters, for example: skin clinic.");
  if (!(await db.getLocations(scope.userId)).ids.includes(scope.loc)) return no("invalid", "This location no longer exists.");
  // A current copy of the Business Profile (it may hold the map position); this can also update the listing.
  const { conn } = await currentProfile(scope);
  const placeId = (await db.getBusiness(scope))?.placeId;
  if (!placeId || !validPlaceId(placeId)) return no("invalid", "Add your Google Place ID in Settings first.");

  const points = GRID_SIZE ** 2, allowance = gridPointsPerDay();
  const { used, error: full } = await gridRefusal(scope.userId, points, allowance);
  if (full) return no("app_limit", full);
  // The 25 searches have their own hourly limit, checked first and counted only once the middle is known. Finding the
  // middle is one ordinary Places request.
  const gridKey = `grid:${scope.userId}`, hourly = gridLimit(allowance, points);
  const hourlyFull = async () => no("app_limit", await hourlyLimitMessage("grid searches", gridKey, hourly, points));
  if (!(await peekShared(gridKey, hourly, points)).ok) return hourlyFull();

  const scanId = randomUUID();
  let run;
  try {
    run = await claimScanRun(scope, { id: scanId, phrase: keyword, placeId, trigger: input.trigger });
  } catch (e) {
    if (!(e instanceof DailyPointsTaken)) throw e;
    return no("app_limit", (await gridRefusal(scope.userId, points, allowance)).error ?? `Your other scans, still running now, have taken the last of your ${allowance} daily grid points. If one of them fails, its points come back.`);
  }
  if (!run) return no("running", `A scan for "${keyword}" is already running for this location. Wait a minute, then reload the page to see it.`);
  // The result matters more than this record of it: a failure to save the record is logged, and the lease ends the run.
  const end = (e: RunEnd) => finishScanRun(scope, run, e).catch((x) => console.error("[scan] run not closed:", x instanceof Error ? x.message : x));
  const stop = async (out: ScanOutcome) => {
    if (!out.ok) await end({ status: "failed", reason: out.reason as ScanFailure });
    return out;
  };
  let counted = false;
  try {
    const wait = await placesBudget(scope.userId);
    if (wait) return await stop(no("app_limit", wait));
    const profile = live(conn) && conn.profile?.location === conn.locationName ? conn.profile : undefined;
    const { centre, source } = await gridCentre(placeId, profile, (await db.getPlaces(scope)).ownCentre);
    if (!(await takeShared(gridKey, hourly, points)).ok) return await stop(await hourlyFull());
    counted = true;
    const r = await scanGrid(placeId, keyword, centre);
    await recordScan(scope, {
      id: scanId, keyword, size: GRID_SIZE, maxKm: GRID_MAX_KM, at: new Date().toISOString(), placeId,
      source: "places_new", language: GRID_LANGUAGE, region: GRID_REGION, centreSource: source, centre, points: r.points, ranks: r.ranks, leaders: storedLeaders(r.leaders),
    });
    const measured = points - r.failed;
    await end({ status: measured * 2 >= points ? "succeeded" : "incomplete", measured });
    const now = await gridPointsUsed(scope.userId).catch(() => used + points);
    return { ok: true, scanId, leaders: r.leaders, failed: r.failed, quota: r.points.some((p) => p.error === "quota"), left: Math.floor(Math.max(0, allowance - now) / points) };
  } catch (e) {
    const error = e instanceof Error ? e.message : "The scan failed.";
    if (e instanceof PlacesBusy) {
      // Held back before reaching Google: the searches are not counted against the user.
      if (counted) await refundShared(gridKey, points).catch(() => undefined);
      return stop(no(e.cause === "guard" ? "busy" : "google_quota", error, e.retryAfterSec));
    }
    if (e instanceof CentreNeeded) return stop(no("centre", error));
    const why = placesFailure(e);
    return stop(no(why === "quota" ? "google_quota" : why, error));
  }
}

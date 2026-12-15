import "server-only";
import { db } from "./store";
import { pointsFreeAt, pointsUsed } from "./grid";

/** Grid points used in the last 24 hours across all of the user's locations (from saved scans, so restarts keep it). */
export async function gridPointsUsed(userId: string): Promise<number> {
  return pointsUsed(await allScans(userId));
}

/** Why a scan of `need` points does not fit in today's allowance, what is left and when it will fit. null: it fits. */
export async function gridRefusal(userId: string, need: number, allowance: number): Promise<{ used: number; error: string | null }> {
  const scans = await allScans(userId), used = pointsUsed(scans);
  if (used + need <= allowance) return { used, error: null };
  const at = pointsFreeAt(scans, need, allowance);
  const mins = at ? Math.max(1, Math.ceil((at - Date.now()) / 60_000)) : 0;
  const wait = mins >= 60 ? `${Math.floor(mins / 60)} h ${mins % 60} min` : `${mins} min`;
  return {
    used,
    error: `This scan needs ${need} grid points, and ${Math.max(0, allowance - used)} of your ${allowance} daily points are left (all locations together). ${at ? `The next scan will fit in about ${wait}: p` : "P"}oints come back 24 hours after each scan.`,
  };
}

async function allScans(userId: string) {
  const { ids } = await db.getLocations(userId);
  return (await Promise.all(ids.map((loc) => db.getPlaces({ userId, loc })))).flatMap((p) => p.scans);
}

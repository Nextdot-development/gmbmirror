import "server-only";
import { validPoint } from "./grid";
import { listingPoint } from "./places";
import type { CentreSource, GbpProfileSnapshot, LatLng, PlacesHistory } from "./types";

/** Google shows no public position for the business, and the owner has not confirmed one. */
export class CentreNeeded extends Error {
  constructor() {
    super("Google shows no public address for this business, so the middle of the grid is not known. Confirm your business location below, then run the scan again.");
    this.name = "CentreNeeded";
  }
}

/**
 * The middle of the grid, from the best source that really knows it:
 * 1. the verified Business Profile's own map position. Google returns it only for some profiles;
 * 2. the public Google listing of exactly this Place ID, read fresh;
 * 3. a point the owner confirmed, only when there is no public position (a service-area business).
 * Never guessed from a city, a name or a search. A Google failure is reported, not replaced by another source.
 * `profile`: the snapshot of the chosen location, only if it is this listing's.
 */
export async function gridCentre(placeId: string, profile: GbpProfileSnapshot | undefined, own: PlacesHistory["ownCentre"]): Promise<{ centre: LatLng; source: CentreSource; requests: number }> {
  if (profile && profile.placeId !== placeId) profile = undefined;
  if (profile?.verified && profile.serviceAreaOnly === false && validPoint(profile.latlng)) {
    return { centre: { lat: profile.latlng.lat, lng: profile.latlng.lng }, source: "gbp", requests: 0 };
  }
  let requests = 0;
  // For a service-area business Google's listing can carry a position that is not the business: it is not used.
  if (profile?.serviceAreaOnly !== true) {
    requests = 1;
    const centre = await listingPoint(placeId, profile?.serviceAreaOnly === false);
    if (centre) return { centre, source: "listing", requests };
  }
  if (own?.placeId === placeId && validPoint(own)) return { centre: { lat: own.lat, lng: own.lng }, source: "owner", requests };
  throw new CentreNeeded();
}

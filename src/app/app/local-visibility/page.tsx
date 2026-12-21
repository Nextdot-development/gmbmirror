import type { Metadata } from "next";
import { requireBusiness } from "@/lib/ctx";
import { db } from "@/lib/store";
import { env } from "@/lib/env";
import { live } from "@/lib/gbp";
import { historyFor } from "@/lib/listing-history";
import { researchQuery } from "@/lib/keywords";
import { gridPointsPerDay } from "@/lib/grid";
import { gridPointsUsed } from "@/lib/grid-server";
import Link from "next/link";
import { ArrowRight } from "@phosphor-icons/react/dist/ssr";
import { VisibilityGrid } from "@/components/Places";

export const metadata: Metadata = { title: "Local visibility" };

/** Where the business shows up around it: the grid. */
export default async function LocalVisibilityPage() {
  const { user, scope, business: b } = await requireBusiness(["google", "places"]);
  const [google, all, used] = await Promise.all([db.getGoogle(scope), db.getPlaces(scope), gridPointsUsed(user.id)]);
  // Only what was measured for the current listing.
  const places = historyFor(all, b.placeId, researchQuery(b));
  // Without a public address the owner confirms the middle of the grid. A point confirmed for another listing is not used.
  const snap = live(google) && google.profile?.location === google.locationName && google.profile.placeId === b.placeId ? google.profile : undefined;
  const ownCentre = all.ownCentre?.placeId === b.placeId && snap?.serviceAreaOnly !== false ? all.ownCentre : undefined;
  const note = !env.placesConfigured()
    ? "Live Google data needs GOOGLE_PLACES_API_KEY on the server. Ask whoever runs this app to add it."
    : !b.placeId
      ? "Add your Google Place ID in Settings (use Find on Google) to turn this on."
      : null;
  return (
    <div className="flex flex-col gap-8">
      <header>
        <h1 className="heading-4">Local visibility</h1>
        <p className="body-3 mt-1 text-muted">See where you show up around your business, and who shows up instead.</p>
      </header>

      <section className="card" aria-labelledby="grid-h">
        <h2 id="grid-h" className="heading-6 mb-4">Where you show up</h2>
        {/* The daily allowance is about cost, so it counts every scan of every location and listing. */}
        {note ? <p className="hint">{note}</p> : (
          <VisibilityGrid scans={places.scans} pointsLeft={Math.max(0, gridPointsPerDay() - used)} allowance={gridPointsPerDay()} keywords={b.keywords ?? []} own={ownCentre} needsCentre={snap?.serviceAreaOnly === true} />
        )}
      </section>

      <Link href="/app/competitors" className="card card-hover flex items-center justify-between gap-4">
        <span><span className="title-2 block">Who ranks above you, keyword by keyword</span><span className="body-6 text-muted">See your position for each search that matters, and what to do about it.</span></span>
        <ArrowRight size={20} className="shrink-0 text-brand" aria-hidden />
      </Link>
    </div>
  );
}

import type { Metadata } from "next";
import { requireBusiness } from "@/lib/ctx";
import { db } from "@/lib/store";
import { env } from "@/lib/env";
import { live } from "@/lib/gbp";
import { historyFor } from "@/lib/listing-history";
import { categoryQuery } from "@/lib/places";
import { gridPointsPerDay } from "@/lib/grid";
import { gridPointsUsed } from "@/lib/grid-server";
import { ExplainCompetitors } from "@/components/forms";
import { fmtDate } from "@/components/bits";
import { Competitors, VisibilityGrid } from "@/components/Places";
import { HeadToHead } from "@/components/HeadToHead";

export const metadata: Metadata = { title: "Local visibility" };

/** Where the business shows up around it (the grid), and how it compares with the top results for its category. */
export default async function LocalVisibilityPage() {
  const { user, scope, business: b } = await requireBusiness(["google", "places"]);
  const [google, all, used] = await Promise.all([db.getGoogle(scope), db.getPlaces(scope), gridPointsUsed(user.id)]);
  // Only what was measured for the current listing.
  const places = historyFor(all, b.placeId, categoryQuery(b));
  // Without a public address the owner confirms the middle of the grid. A point confirmed for another listing is not used.
  const snap = live(google) && google.profile?.location === google.locationName && google.profile.placeId === b.placeId ? google.profile : undefined;
  const ownCentre = all.ownCentre?.placeId === b.placeId && snap?.serviceAreaOnly !== false ? all.ownCentre : undefined;
  const note = !env.placesConfigured()
    ? "Live Google data needs GOOGLE_PLACES_API_KEY on the server. Ask whoever runs this app to add it."
    : !b.placeId
      ? "Add your Google Place ID in Settings (use Find on Google) to turn this on."
      : null;
  const comparison = note ? undefined : places.competitors?.[0];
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

      <section className="card" aria-labelledby="cmp-h">
        <h2 id="cmp-h" className="heading-6">You vs competitors</h2>
        <p className="caption-2 mb-4 mt-1 text-muted">Compared with the top 10 Google results for your category in {b.location}.</p>
        {comparison ? <HeadToHead snap={comparison} /> : null}
        {note ? <p className="hint">{note}</p> : <Competitors placeId={b.placeId!} again={Boolean(comparison)} />}
        {comparison ? (
          <div className="mt-4" data-testid="competitor-explanation">
            {comparison.explanation ? (
              <details className="panel-soft p-4">
                <summary className="title-4 cursor-pointer text-brand-strong">Why they may be more visible</summary>
                <p className="body-6 mt-2">{comparison.explanation}</p>
                <p className="caption-5 mt-1 text-muted">Written by Claude from the comparison counts of {fmtDate(comparison.at)}. An interpretation, not data from Google.</p>
              </details>
            ) : <ExplainCompetitors />}
          </div>
        ) : null}
      </section>
    </div>
  );
}

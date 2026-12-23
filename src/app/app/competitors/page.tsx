import type { Metadata } from "next";
import Link from "next/link";
import { requireBusiness } from "@/lib/ctx";
import { db } from "@/lib/store";
import { env } from "@/lib/env";
import { historyFor } from "@/lib/listing-history";
import { currentResults, positionBefore, researchQuery } from "@/lib/keywords";
import { KeywordResearch } from "@/components/KeywordResearch";

export const metadata: Metadata = { title: "Competitors" };
/** Covers the actions of this page: Claude may read the owner's website first, which is given up after 90 to 100 seconds. */
export const maxDuration = 120;

/** The searches the business should be found for, its position in each, who is shown instead, and what to do. */
export default async function CompetitorsPage() {
  const { scope, business: b } = await requireBusiness(["google", "places"]);
  // Only what was measured for the current listing and city.
  const [snap, older] = historyFor(await db.getPlaces(scope), b.placeId, researchQuery(b)).competitors ?? [];
  const phrases = b.keywords ?? [], results = currentResults(snap, phrases);
  return (
    <div className="flex flex-col gap-8">
      <header>
        <h1 className="heading-4">Competitors</h1>
        <p className="body-3 mt-1 text-muted">The searches your customers type, where you stand in each, and who is shown above you.</p>
      </header>
      {!env.placesConfigured() ? (
        <p className="card body-6">Live Google data needs GOOGLE_PLACES_API_KEY on the server. Ask whoever runs this app to add it.</p>
      ) : !b.placeId ? (
        <p className="card body-6">First tell us which Google listing is yours: <Link href="/app/settings" className="underline">add your Google Place ID in Settings</Link> (use Find on Google).</p>
      ) : (
        <KeywordResearch key={`${scope.loc}:${b.placeId}`} loc={scope.loc} placeId={b.placeId} city={b.location} saved={phrases} ai={env.anthropicConfigured()}
          results={results.map((r) => ({ ...r, before: positionBefore(older, r.phrase) }))} failed={snap?.failed ?? []} repeated={snap?.repeated} at={results.length ? snap?.at : undefined} plan={results.length ? snap?.plan : undefined} />
      )}
    </div>
  );
}

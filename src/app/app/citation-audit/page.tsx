import type { Metadata } from "next";
import Link from "next/link";
import { requireBusiness } from "@/lib/ctx";
import { db } from "@/lib/store";
import { env } from "@/lib/env";
import { live } from "@/lib/gbp";
import { checksLeft, searchable } from "@/lib/citation-audit";
import { citationRows, citationSummary, directoriesFor, startDetails } from "@/lib/citations";
import { CitationAuditView } from "@/components/CitationAudit";

export const metadata: Metadata = { title: "Citation Audit" };
/** Covers the audit action: directories are searched side by side, and each search is given up after 45 seconds. */
export const maxDuration = 60;

/** Where the business is listed online, and whether the owner's listings show the same details. */
export default async function CitationAuditPage() {
  const { user, scope, business: b } = await requireBusiness(["google", "citations"]);
  const [google, audit, left] = await Promise.all([db.getGoogle(scope), db.getCitations(scope), checksLeft(user.id)]);
  const profile = live(google) && google.profile?.location === google.locationName ? google.profile : undefined;
  const rows = citationRows(audit, b.type);
  return (
    <div className="flex flex-col gap-8">
      <header>
        <h1 className="heading-4">Citation Audit</h1>
        <p className="body-3 mt-1 text-muted">Find your listings on other directories and check that they show the same details as Google.</p>
      </header>
      <CitationAuditView key={scope.loc} loc={scope.loc} rows={rows} summary={citationSummary(rows)} details={startDetails(b, profile)} left={left}
        directories={directoriesFor(b.type)} searchable={env.anthropicConfigured() ? searchable() : []}
        source={profile ? "From your Google Business Profile." : <>From your saved business details. <Link href="/app/google-profile" className="underline">Connect Google</Link> to fill in your Google address.</>} />
    </div>
  );
}

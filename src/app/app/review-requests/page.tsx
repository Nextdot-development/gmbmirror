import type { Metadata } from "next";
import Link from "next/link";
import QRCode from "qrcode";
import { requireBusiness } from "@/lib/ctx";
import { copyFor } from "@/lib/business";
import { db } from "@/lib/store";
import { env } from "@/lib/env";
import { live } from "@/lib/gbp";
import { linkCounts } from "@/lib/review-links";
import { fillMessage, qrCaption, reviewChange, reviewLink, standardMessage } from "@/lib/review-requests";
import { fmtDate } from "@/components/bits";
import { ReviewRequests } from "@/components/ReviewRequests";
import { ReviewShare } from "@/components/ReviewShare";

export const metadata: Metadata = { title: "Review Requests" };

/** Ask a customer for a Google review from the business's own WhatsApp. Customer details never reach this server. */
export default async function ReviewRequestsPage() {
  const { user, scope, business: b } = await requireBusiness(["google", "share_events", "review_stats"]);
  const google = await db.getGoogle(scope);
  const link = reviewLink(b, google);
  const head = (
    <header>
      <h1 className="heading-4">Review Requests</h1>
      <p className="body-3 mt-1 text-muted">Ask for a Google review from your own WhatsApp.</p>
    </header>
  );
  if (!link) return (
    <div className="flex flex-col gap-8">
      {head}
      <section className="card">
        <h2 className="heading-6">Choose your Google listing first</h2>
        <p className="body-6 mb-4 mt-1 text-muted">We need it to make your review link and QR code. It takes a minute.</p>
        <Link href="/app/settings#listing" className="btn btn-primary">Find my listing</Link>
      </section>
    </div>
  );

  const [counts, stats, shares, qr, printQr] = await Promise.all([
    linkCounts(scope),
    db.getLocal<{ at: string; count?: number }[]>(scope, "review_stats", []),
    db.getLocal<Record<string, Record<string, number>>>(scope, "share_events", {}),
    QRCode.toDataURL(link, { margin: 2, width: 192 }),
    // A larger copy for printing; the browser adds the business name and saves it as a PNG.
    QRCode.toDataURL(link, { margin: 1, width: 800 }),
  ]);
  const template = b.reviewMessage ?? standardMessage(b);
  const change = live(google) ? reviewChange(stats) : null;
  const reviews = change
    ? { value: `${change.change > 0 ? "+" : ""}${change.change}`, note: `Change in your Google total since ${fmtDate(change.since)}. Not linked to a request.` }
    : { value: "-", note: live(google) ? "Shown once Google's total has been read on two days" : "Connect Google to see this" };
  const c = shares[new Date().toISOString().slice(0, 7)] ?? {};

  return (
    <div className="flex flex-col gap-8">
      {head}
      <ReviewRequests key={scope.loc} userId={user.id} loc={scope.loc} business={b.name} healthcare={b.type === "healthcare"} who={copyFor(b.type).customer}
        template={template} custom={Boolean(b.reviewMessage)} link={link} tracked={`${env.appUrl().replace(/\/+$/, "")}/r/`} counts={counts} reviews={reviews} />

      <section className="card" aria-labelledby="rr-qr">
        <h2 id="rr-qr" className="heading-6">QR code and review link</h2>
        <p className="caption-2 mt-1 text-muted">For a printed card, or if WhatsApp does not open. These use your direct Google link, so clicks are not counted.</p>
        <div className="mt-4 flex flex-col gap-4 sm:flex-row sm:items-start">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={qr} alt="QR code that opens your Google review page" width={192} height={192} className="rounded-xl border border-line" />
          <div className="min-w-0">
            <p className="body-6 break-all text-muted">{link}</p>
            <ReviewShare message={fillMessage(template, { business: b.name, link })} caption={qrCaption(b.language)} businessName={b.name} printQr={printQr} link={link} />
            <p className="caption-2 mt-3 text-muted" data-testid="share-counts">
              This month: {c.qr_downloaded ?? 0} QR downloads, {c.link_copied ?? 0} link copies, {c.message_copied ?? 0} message copies. Whether a customer then wrote a review is not known.
            </p>
          </div>
        </div>
        <p className="hint mt-4">Ask every {copyFor(b.type).customer}, not only happy ones. Everyone goes to the same Google page. Google does not allow offers or gifts for reviews, or pressure to review while the {copyFor(b.type).customer} is with you.</p>
      </section>
    </div>
  );
}

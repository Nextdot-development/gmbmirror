import type { Metadata } from "next";
import { requireScope } from "@/lib/ctx";
import { db, type Scope } from "@/lib/store";
import { directorySource, discoverLocations, gbpStatus, live, withGoogle } from "@/lib/gbp";
import { loadGrowth } from "@/lib/growth-server";
import { categoryInfo } from "@/lib/business";
import { addLocationAction, refreshBusinessesAction, switchLocationAction } from "@/app/actions";
import { AddGoogleLocationForm, RemoveLocationForm } from "@/components/forms";
import { CONN_BADGE } from "@/components/GoogleConnection";
import { fmtDate } from "@/components/bits";

export const metadata: Metadata = { title: "Locations" };

type Row = {
  id: string; active: boolean; name: string; place: string; status: keyof typeof CONN_BADGE | "setup"; google?: string; checkedAt?: string;
  health?: number; audit?: number; rating?: string; scheduled: number; drafts: number; waiting: number; lastCheck?: string;
};

/** One location's summary, from its own stored data only (no Google calls, nothing shared between locations). */
async function summary(scope: Scope, active: boolean, i: number): Promise<Row> {
  // Everything this summary reads, in one round trip per location.
  await db.preload(scope, ["business", "google", "posts", "replies", "places", "checks", "growth"]);
  const b = await db.getBusiness(scope);
  if (!b) return { id: scope.loc, active, name: `New location ${i + 1}`, place: "Setup not finished", status: "setup", scheduled: 0, drafts: 0, waiting: 0 };
  const [google, posts, replies, { view, places, checks }] = await Promise.all([db.getGoogle(scope), db.getPosts(scope), db.getReplies(scope), loadGrowth(scope, b)]);
  const snap = live(google) && google.profile?.location === google.locationName ? google.profile : undefined;
  return {
    id: scope.loc, active, name: b.name, place: `${b.location} · ${categoryInfo(b.category, b.type).label}`, status: gbpStatus(google),
    google: google?.locationTitle ? [google.locationTitle, google.accountTitle ?? google.accountLabel].filter(Boolean).join(" · ") : undefined, checkedAt: google?.access?.checkedAt,
    health: view.health?.score, audit: places.profileScores[0]?.score,
    rating: snap?.rating ? `${snap.rating.toFixed(1)} (${snap.reviewCount ?? 0})` : undefined,
    scheduled: posts.filter((p) => p.status === "approved" && p.scheduledAt).length,
    drafts: posts.filter((p) => p.status === "draft").length,
    waiting: Object.values(replies).filter((r) => r.status === "approved").length,
    lastCheck: checks[0]?.checkedAt,
  };
}

type Search = { error?: string; removed?: string; refresh?: string; checked?: string; lost?: string; new?: string; cut?: string; wait?: string; added?: string; full?: string; unsynced?: string };

export default async function Locations({ searchParams }: { searchParams: Promise<Search> }) {
  const sp = await searchParams;
  const { user, scope } = await requireScope();
  const idx = await db.getLocations(user.id);
  const rows = await Promise.all(idx.ids.map((id, i) => summary({ userId: user.id, loc: id }, id === idx.active, i)));
  // Business Profile locations the connected Google sign-in manages that are not in the app yet (every account and
  // page, duplicates listed once). The sign-in is the current location's, or another connected location's.
  const src = await directorySource(user.id, idx.ids, scope.loc);
  let addable: { location: string; title: string; address: string; account?: string; accountType?: string }[] = [];
  let addError: string | undefined;
  let cut = false;
  if (src) {
    try {
      const { locations, truncated } = await withGoogle(src.scope, src.conn, "locations", discoverLocations);
      cut = truncated;
      const taken = new Set((await Promise.all(idx.ids.map((id) => db.getGoogle({ userId: user.id, loc: id })))).map((c) => c?.locationName).filter(Boolean));
      addable = locations.filter((l) => !taken.has(l.location)).map((l) => ({ location: l.location, title: l.title, address: l.address, account: l.accountName, accountType: l.accountType }));
    } catch (e) {
      addError = e instanceof Error ? e.message : "Google could not be reached.";
    }
  }
  const ready = rows.filter((r) => r.status !== "setup");
  const healthRows = ready.filter((r) => r.health !== undefined);
  const avgHealth = healthRows.length ? Math.round(healthRows.reduce((n, r) => n + r.health!, 0) / healthRows.length) : undefined;

  return (
    <div className="flex flex-col gap-8">
      <header>
        <h1 className="heading-4">Locations</h1>
        <p className="body-3 mt-1 text-muted">Every business location in your account. Each one has its own reviews, posts, audits, rankings and settings.</p>
      </header>
      {sp.error === "limit" ? <p role="alert" className="field-error">You can manage up to 25 locations.</p> : null}
      {sp.removed ? <p role="status" className="body-6 font-medium text-ok" data-testid="location-removed">The location was removed. Your other locations were not changed.</p> : null}
      <RefreshNote sp={sp} />
      {sp.added ? (
        <p role="status" className="body-6 font-medium text-ok" data-testid="locations-added">
          {sp.added === "1" ? "1 location was added." : `${sp.added} locations were added.`} Each has its own reviews, posts, reports and settings.
          {sp.full ? " The 25-location limit was reached, so the rest were not added." : ""}{sp.unsynced ? ` ${sp.unsynced} could not load their Google details yet; open them to try again.` : ""}
        </p>
      ) : null}

      <section aria-labelledby="ov-h">
        <h2 id="ov-h" className="sr-only">Account overview</h2>
        <dl className="grid grid-cols-2 gap-3 md:grid-cols-4" data-testid="account-overview">
          <Stat label="Locations" value={String(rows.length)} />
          <Stat label="Connected to Google" value={String(rows.filter((r) => r.status === "connected").length)} />
          <Stat label="Average health score" value={avgHealth === undefined ? "Not measured" : `${avgHealth} / 100`} />
          <Stat label="Posts scheduled" value={String(rows.reduce((n, r) => n + r.scheduled, 0))} />
        </dl>
      </section>

      <ul className="flex flex-col gap-3" aria-label="Your locations">
        {rows.map((r) => (
          <li key={r.id} className={`card flex flex-col gap-3 ${r.active ? "border-brand" : ""}`} data-location={r.id}>
            <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
            <div className="min-w-0">
              <p className="title-3 break-words">{r.name} {r.active ? <span className="badge ml-1">Showing now</span> : null}</p>
              <p className="caption-2 text-muted">{r.place}</p>
              {r.google ? <p className="caption-2 text-muted" data-testid="google-binding">On Google: {r.google}</p> : null}
              <div className="mt-2 flex flex-wrap gap-2">
                {r.status === "setup" ? <span className="badge badge-warn">Finish setup</span> : <span className={`badge ${CONN_BADGE[r.status].c}`}>Google: {CONN_BADGE[r.status].t}</span>}
                {r.checkedAt ? <span className="caption-2 text-muted">Access checked {fmtDate(r.checkedAt)}</span> : null}
              </div>
              <p className="caption-2 mt-2 text-muted">
                {[r.health !== undefined ? `Health ${r.health}/100` : null, r.audit !== undefined ? `Profile audit ${r.audit}/100` : null, r.rating ? `Rating ${r.rating}` : null,
                  `${r.scheduled} scheduled · ${r.drafts} draft posts`, r.waiting ? `${r.waiting} approved replies to publish` : null, r.lastCheck ? `AI visibility checked ${fmtDate(r.lastCheck)}` : null].filter(Boolean).join(" · ")}
              </p>
            </div>
            <form action={switchLocationAction}>
              <input type="hidden" name="loc" value={r.id} />
              <button type="submit" className={`btn btn-sm ${r.active ? "btn-secondary" : "btn-primary"}`}>{r.active ? "Open dashboard" : "Switch to this location"}</button>
            </form>
            </div>
            {rows.length > 1 ? <RemoveLocationForm loc={r.id} name={r.name} connected={r.status !== "setup" && r.status !== "not_connected" && r.status !== "not_configured"} /> : null}
          </li>
        ))}
      </ul>

      <section className="card flex flex-col gap-4" aria-labelledby="add-h">
        <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
          <div>
            <h2 id="add-h" className="heading-6">Add a location</h2>
            <p className="caption-2 mt-1 text-muted">Every Business Profile account and location your connected Google account can manage.</p>
          </div>
          {src ? (
            <form action={refreshBusinessesAction}>
              <button type="submit" className="btn btn-secondary btn-sm">Refresh businesses</button>
            </form>
          ) : null}
        </div>
        {addable.length ? <AddGoogleLocationForm options={addable} /> : null}
        {addError ? <p role="alert" className="field-error">{addError}</p> : null}
        {cut ? <p className="hint">Google returned more locations than can be listed at once; some may be missing here.</p> : null}
        {src && !addable.length && !addError ? <p className="body-6 text-muted" data-testid="none-to-add">Every location on your connected Google account is already added.</p> : null}
        {!src ? <p className="body-6 text-muted" data-testid="no-google">Connect Google on any location to list and add the other Business Profile locations you manage.</p> : null}
        <form action={addLocationAction}>
          <button type="submit" className="btn btn-secondary">Add a location by hand</button>
          <p className="hint">You enter its basic details, then connect it to Google.</p>
        </form>
      </section>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="inset">
      <dt className="caption-2 text-muted">{label}</dt>
      <dd className="title-2">{value}</dd>
    </div>
  );
}

/** What "Refresh businesses" found, in plain words. */
function RefreshNote({ sp }: { sp: Search }) {
  if (sp.refresh === "limit") return <p role="alert" className="field-error">Businesses were refreshed several times just now. Try again in about {sp.wait ?? "10"} minutes.</p>;
  if (sp.refresh === "error") return <p role="alert" className="field-error" data-testid="refresh-result">Google could not list your businesses just now, so nothing was changed. Try again in a few minutes.</p>;
  if (sp.refresh !== "done") return null;
  const lost = Number(sp.lost ?? 0), fresh = Number(sp.new ?? 0);
  return (
    <p role="status" className={`body-6 font-medium ${lost ? "text-bad" : "text-ok"}`} data-testid="refresh-result">
      Businesses refreshed from Google.{" "}
      {lost ? `${lost} location${lost === 1 ? " is" : "s are"} no longer accessible with your Google account: nothing will be published there, and no other location was chosen in its place.` : "Every connected location is still accessible."}
      {fresh ? ` ${fresh} more location${fresh === 1 ? " is" : "s are"} available to add below.` : ""}
      {sp.cut ? " Google's list was cut short, so locations not in it were not marked." : ""}
    </p>
  );
}

"use client";
import { useActionState, useEffect, useRef, useState } from "react";
import { Roboto } from "next/font/google";
import {
  competitorsAction, confirmCentreAction, profileAuditAction, rankScanAction,
  type AuditState, type CompetitorState, type FormState, type GridState,
} from "@/app/actions";
import { GRID_MAX_KM, GRID_SIZE } from "@/lib/grid";
import type { GridScan, LatLng } from "@/lib/types";
import { ScanResult } from "./GridView";
import { Msg, SubmitButton } from "./ui";
import { Meter, Ring } from "./bits";

const roboto = Roboto({ weight: "400", subsets: ["latin"], display: "swap" });

/** Required attribution for Places data shown without a Google map: the text "Google Maps", unchanged and unwrapped. */
export function GoogleMapsAttribution() {
  return (
    <p className="caption-5 mt-3 text-muted">
      Data:{" "}
      <span translate="no" className={roboto.className} style={{ fontSize: 12, color: "#5E5E5E", whiteSpace: "nowrap", fontWeight: 400 }}>Google Maps</span>
    </p>
  );
}

/** Profile audit from live Place Details. */
export function ProfileAudit() {
  const [s, action] = useActionState<AuditState, FormData>(profileAuditAction, {});
  const delta = s.score !== undefined && s.previous !== undefined ? s.score - s.previous : null;
  return (
    <div>
      <form action={action}><SubmitButton small pending="Checking Google">{s.score === undefined ? "Run profile audit" : "Run again"}</SubmitButton></form>
      {s.error ? <p role="alert" className="field-error">{s.error}</p> : null}
      {s.items ? (
        <div className="mt-4">
          <div className="flex items-center gap-3">
            <Ring value={s.score ?? 0} total={100} />
            <div>
              <p className="caption-1 text-muted">Profile score for {s.name}</p>
              <p className="heading-5 kpi">{s.score}<span className="title-3 text-muted"> / 100</span></p>
              {delta !== null ? <p className={`caption-2 ${delta > 0 ? "text-ok" : delta < 0 ? "text-bad" : "text-muted"}`}>{delta === 0 ? "No change" : `${delta > 0 ? "+" : ""}${delta}`} vs previous audit</p> : null}
            </div>
          </div>
          <ul className="mt-4 flex flex-col gap-3">
            {s.items.map((i) => (
              <li key={i.label} className="inset">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="title-4">{i.label}: <span className="body-6 text-muted">{i.value}</span></span>
                  <span className="caption-3">{i.points} / {i.max}</span>
                </div>
                <div className="mt-2"><Meter value={i.points} total={i.max} /></div>
                {i.fix ? <p className="caption-2 mt-2 text-muted">How to improve: {i.fix}</p> : null}
              </li>
            ))}
          </ul>
          <GoogleMapsAttribution />
        </div>
      ) : null}
    </div>
  );
}

const yesNo = (v?: boolean) => (v === undefined ? "–" : v ? "Yes" : "No");

/** Top 10 businesses for the category and city, with the owner's business highlighted, and a gap analysis. */
export function Competitors({ placeId, again = false }: { placeId: string; again?: boolean }) {
  const [s, action] = useActionState<CompetitorState, FormData>(competitorsAction, {});
  return (
    <div>
      <form action={action}><SubmitButton small variant="secondary" pending="Searching Google">{s.list || again ? "Compare again" : "Compare with competitors"}</SubmitButton></form>
      {s.error ? <p role="alert" className="field-error">{s.error}</p> : null}
      {s.list ? (
        <details className="mt-4">
          <summary className="title-4 cursor-pointer text-brand-strong">See all {s.list.length} businesses and details</summary>
          <p className="body-5 mt-3">
            Google search: &ldquo;{s.query}&rdquo;. {s.position ? <>You are <strong>#{s.position}</strong> of {s.list.length}.</> : <>You are not in the top {s.list.length}.</>}
          </p>
          {s.commonType ? <p className="caption-2 mt-1 text-muted">Most common Google category among them: {s.commonType.label} ({s.commonType.count} of {s.commonType.of}).</p> : null}
          {s.analysis ? (
            <div className="mt-4 grid gap-4 md:grid-cols-2">
              <div className="inset" aria-labelledby="cmp-gaps">
                <h3 id="cmp-gaps" className="title-4">Where others are ahead</h3>
                {s.analysis.gaps.length ? <ul className="body-6 mt-2 list-disc pl-5">{s.analysis.gaps.map((g) => <li key={g}>{g}</li>)}</ul> : <p className="body-6 mt-2 text-muted">No measure where most of them are ahead.</p>}
              </div>
              <div className="inset" aria-labelledby="cmp-strengths">
                <h3 id="cmp-strengths" className="title-4">Where you are stronger</h3>
                {s.analysis.strengths.length ? <ul className="body-6 mt-2 list-disc pl-5">{s.analysis.strengths.map((g) => <li key={g}>{g}</li>)}</ul> : <p className="body-6 mt-2 text-muted">No measure where you are ahead of most of them yet.</p>}
              </div>
              {s.analysis.actions.length ? (
                <div className="inset md:col-span-2" aria-labelledby="cmp-actions">
                  <h3 id="cmp-actions" className="title-4">Recommended actions</h3>
                  <ol className="body-6 mt-2 list-decimal pl-5">{s.analysis.actions.map((a) => <li key={a}>{a}</li>)}</ol>
                </div>
              ) : null}
              {s.analysis.notes.length ? <ul className="caption-2 text-muted md:col-span-2">{s.analysis.notes.map((n) => <li key={n}>{n}</li>)}</ul> : null}
            </div>
          ) : null}
          <div className="mt-4 overflow-x-auto">
            <table className="w-full min-w-[640px] text-left body-6">
              <thead className="caption-3 text-muted">
                <tr><th className="py-2 pr-3">#</th><th className="py-2 pr-3">Business</th><th className="py-2 pr-3">Rating</th><th className="py-2 pr-3">Reviews</th><th className="py-2 pr-3">Photos</th><th className="py-2 pr-3">Website</th><th className="py-2 pr-3">Phone</th><th className="py-2">Type</th></tr>
              </thead>
              <tbody>
                {s.list.map((p, i) => (
                  <tr key={p.id} className={`border-t border-line ${p.id === placeId ? "bg-accent-soft font-semibold" : ""}`}>
                    <td className="py-2 pr-3">{i + 1}</td>
                    <td className="py-2 pr-3">{p.name}{p.id === placeId ? " (you)" : ""}</td>
                    <td className="py-2 pr-3">{p.rating?.toFixed(1) ?? "–"}</td>
                    <td className="py-2 pr-3">{p.reviews}</td>
                    <td className="py-2 pr-3">{p.photos === undefined ? "–" : p.photos >= 10 ? "10+" : p.photos}</td>
                    <td className="py-2 pr-3">{yesNo(p.website)}</td>
                    <td className="py-2 pr-3">{yesNo(p.phone)}</td>
                    <td className="py-2">{p.type ?? "–"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="hint">Photos: Google returns at most 10 photos per place here, so 10+ means &ldquo;at least 10&rdquo;. &ldquo;–&rdquo; means Google did not say.</p>
          <GoogleMapsAttribution />
        </details>
      ) : null}
    </div>
  );
}

/** For businesses without a public address: the owner says where the grid's middle is. Nothing is guessed or filled in. */
function ConfirmCentre({ own }: { own?: LatLng }) {
  const [s, action] = useActionState<FormState, FormData>(confirmCentreAction, {});
  return (
    <form action={action} className="inset mb-4" data-testid="confirm-centre">
      <h3 className="title-4">{own ? "Your confirmed business location" : "Confirm your business location"}</h3>
      <p className="caption-2 mt-1 text-muted">
        Google shows no public address for this business, so the grid needs its middle from you. In Google Maps, right-click the place you work from
        (on a phone, press and hold it) and copy the two numbers. They are used only for this grid and are not sent to your Google profile.
      </p>
      <div className="mt-3 flex flex-wrap items-end gap-3">
        <div className="min-w-[200px] flex-1">
          <label htmlFor="g-point" className="label">Latitude, longitude</label>
          <input id="g-point" name="point" className="field" placeholder="18.5204, 73.8567" defaultValue={own ? `${own.lat}, ${own.lng}` : ""} required maxLength={80} autoComplete="off" />
        </div>
        <SubmitButton small pending="Saving">{own ? "Update location" : "Confirm location"}</SubmitButton>
      </div>
      <label className="caption-2 mt-2 flex items-center gap-2"><input type="checkbox" name="confirm" required /> This is where my business is.</label>
      <Msg state={s} />
    </form>
  );
}

/**
 * The scan form, and the latest result (ScanResult): positions in Google Places results at 25 points around the business.
 * `needsCentre`: Google shows no public address, so the owner has to confirm the location (`own`, once confirmed).
 */
export function VisibilityGrid({ scans, pointsLeft, allowance, keywords = [], own, needsCentre = false }: { scans: GridScan[]; pointsLeft: number; allowance: number; keywords?: string[]; own?: LatLng; needsCentre?: boolean }) {
  const [s, action] = useActionState<GridState, FormData>(rankScanAction, {});
  const latest = scans[0];
  // React resets the form after every submit, which cleared the phrase after an error. Keep it and put it back.
  const [keyword, setKeyword] = useState(latest?.keyword ?? "");
  const keywordRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (keywordRef.current) keywordRef.current.value = keyword;
  }, [s, keyword]);
  const points = GRID_SIZE ** 2;
  return (
    <div>
      {needsCentre || own || s.needsCentre ? <ConfirmCentre own={own} /> : null}
      <form action={action} className="flex flex-wrap items-end gap-3">
        <div className="min-w-[200px] flex-1">
          <label htmlFor="g-keyword" className="label">Search phrase</label>
          <input ref={keywordRef} id="g-keyword" name="keyword" className="field" placeholder="skin clinic" value={keyword} onChange={(e) => setKeyword(e.target.value)} required minLength={2} maxLength={80} list="g-keywords" />
          <datalist id="g-keywords">{keywords.map((k) => <option key={k} value={k} />)}</datalist>
        </div>
        <SubmitButton small pending={`Scanning ${points} spots`}>Scan my area</SubmitButton>
      </form>
      <p className="hint" data-testid="grid-cost">
        Checks {points} spots within {GRID_MAX_KM} km of you. {Math.floor(pointsLeft / points)} of {Math.floor(allowance / points)} scans left today. An estimate from Google Places, not your Google Maps ranking.
      </p>
      <div className="mt-2"><Msg state={s} /></div>
      {latest ? <ScanResult scans={scans} readNow={s.scanId === latest.id} live={s.scanId === latest.id ? s.leaders : undefined} onPhrase={(k) => { setKeyword(k); keywordRef.current?.focus(); }} /> : null}
      {latest ? <GoogleMapsAttribution /> : null}
    </div>
  );
}

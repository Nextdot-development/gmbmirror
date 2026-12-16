"use client";
import { useActionState, useState } from "react";
import { answerCitationAction, startCitationAuditAction, type CitationState, type FormState } from "@/app/actions";
import { DIRECTORIES, nameFromUrl, type CitationRow, type CitationSummary, type Outcome, type Seen } from "@/lib/citations";
import type { CitationListing, CitationVerdict, Directory, OwnerCheckAnswer } from "@/lib/types";
import { fmtDate, Ring } from "./bits";
import { Field, Msg, SubmitButton } from "./ui";

const OUTCOME: Record<Outcome, { label: string; tone: string }> = {
  consistent: { label: "Consistent", tone: "badge-ok" },
  inconsistent: { label: "Inconsistent", tone: "badge-bad" },
  not_found: { label: "Not Found", tone: "badge-warn" },
  unverified: { label: "Couldn't Verify", tone: "" },
};
const VERDICT: Record<CitationVerdict, { label: string; tone: string }> = {
  match: { label: "Matches", tone: "badge-ok" },
  mismatch: { label: "Different", tone: "badge-bad" },
  not_shown: { label: "Not Shown", tone: "" },
  unverified: { label: "Couldn't Verify", tone: "badge-warn" },
};
const CONFIRMATION: Record<CitationRow["confirmation"], string> = { confirmed: "Confirmed by you", not_listed: "Not listed, confirmed by you", waiting: "Waiting for you", none: "No listing yet" };

const BASIS: Record<string, string> = { "consistent evidence": "Evidence matched", "inconsistent evidence": "Evidence differs", "consistent owner": "Owner verified", "inconsistent owner": "Owner verified" };
const CHECKS: [OwnerCheckAnswer, string][] = [
  ["address", "Address checked and correct"], ["phone", "Phone checked and correct"], ["both", "Both checked and correct"],
  ["incorrect", "One or more details are incorrect"], ["cannot", "I cannot verify"],
];

type Props = {
  loc: string; rows: CitationRow[]; summary: CitationSummary; left: number; directories: Directory[]; searchable: Directory[];
  details: { name: string; address: string; phone: string; website: string }; source: React.ReactNode;
};

export function CitationAuditView({ loc, rows, summary, left, directories, searchable, details, source }: Props) {
  const [s, action, pending] = useActionState<CitationState, FormData>(startCitationAuditAction, {});
  const v = s.values ?? details;
  const chosen = s.values ? (s.values.directory ?? "").split(",") : directories.filter((d) => !DIRECTORIES[d].optional);
  const audited = rows.some((r) => r.checkedAt || r.confirmation !== "none");
  return (
    <>
      <section className="card" aria-labelledby="cit-details-h">
        <h2 id="cit-details-h" className="heading-6">Your business details</h2>
        <p className="caption-2 mb-4 mt-1 text-muted">{source} Changes here are used for this audit only.</p>
        <form id="citation-form" action={action} key={JSON.stringify(s.values ?? {})} className="flex flex-col gap-4">
          <input type="hidden" name="loc" value={loc} />
          <div className="grid gap-4 md:grid-cols-2">
            <Field label="Business name" name="name" required defaultValue={v.name} error={s.fieldErrors?.name} idPrefix="cit" />
            <Field label="Phone" name="phone" type="tel" defaultValue={v.phone} error={s.fieldErrors?.phone} idPrefix="cit" />
            <Field label="Address with PIN code" name="address" required defaultValue={v.address} error={s.fieldErrors?.address} idPrefix="cit" />
            <Field label="Website" name="website" defaultValue={v.website} error={s.fieldErrors?.website} idPrefix="cit" />
          </div>
          <fieldset>
            <legend className="label">Directories</legend>
            <div className="flex flex-wrap gap-x-6 gap-y-2">
              {directories.map((d) => (
                <label key={d} className="body-6 inline-flex items-center gap-2">
                  <input type="checkbox" name="directory" value={d} defaultChecked={searchable.includes(d) && chosen.includes(d)} disabled={!searchable.includes(d)} />
                  {DIRECTORIES[d].label}{!searchable.includes(d) ? <span className="text-muted">(search off)</span> : DIRECTORIES[d].optional ? <span className="text-muted">(optional)</span> : null}
                </label>
              ))}
            </div>
          </fieldset>
          <div className="flex flex-wrap items-center gap-3">
            <button type="submit" className="btn btn-primary" disabled={pending || !searchable.length || left < 1} aria-busy={pending}>{pending ? "Searching" : "Start Citation Audit"}</button>
            <p className="caption-2 text-muted">
              {!searchable.length ? "Searching is switched off. You can still add your links below." : left < 1 ? "You have used all your directory checks for now. Try again later." : `${left} directory ${left === 1 ? "check" : "checks"} left.`}
            </p>
          </div>
          {pending ? <p role="status" className="body-6 text-muted">Searching the directories. This usually takes under 10 seconds.</p> : <Msg state={s} />}
        </form>
      </section>

      <section className="card" aria-labelledby="cit-score-h" data-testid="citation-summary">
        <h2 id="cit-score-h" className="heading-6 mb-4">Citation Consistency Score</h2>
        <div className="flex flex-col gap-5 lg:flex-row lg:items-center lg:gap-10">
          <div className="flex items-center gap-4 lg:w-80">
            {summary.score === null ? null : <Ring value={summary.score} total={100} size={72} />}
            <div>
              <p className="heading-5 kpi" data-testid="citation-score">{summary.score === null ? "No score yet" : `${summary.score} / 100`}</p>
              <p className="caption-2 mt-1 text-muted">{summary.score === null ? "Needs two confirmed listings whose address the search matched or you checked, or where a detail is wrong." : `${summary.consistent} consistent out of ${summary.judged} confirmed listings that could be judged.`}</p>
              {summary.judged ? <p className="caption-2 mt-1 text-ink" data-testid="citation-basis">{summary.byOwner} of {summary.judged} {summary.judged === 1 ? "result relies" : "results rely"} on owner verification, {summary.judged - summary.byOwner} on search evidence.</p> : null}
            </div>
          </div>
          <dl className="grid flex-1 grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-5">
            {([["Consistent", summary.consistent], ["Inconsistent", summary.inconsistent], ["Not Found (you confirmed)", summary.not_found], ["Couldn't Verify", summary.unverified], ["Directories verified", `${summary.verified} of ${rows.length}`]] as const).map(([label, n]) => (
              <div key={label} className="inset flex flex-col-reverse justify-end"><dt className="caption-2 text-muted">{label}</dt><dd className="title-1">{n}</dd></div>
            ))}
          </dl>
        </div>
      </section>

      <section className="card" aria-labelledby="cit-list-h" aria-busy={pending}>
        <h2 id="cit-list-h" className="heading-6">Your listings</h2>
        <p className="caption-2 mb-4 mt-1 text-muted">
          {summary.waiting ? `${summary.waiting} ${summary.waiting === 1 ? "suggestion is" : "suggestions are"} waiting for you. Open each link and tell us if it is yours.` : audited ? "Nothing counts until you confirm it." : "Start the audit to see suggestions, or add a link you already have."}
        </p>
        <table className="block w-full text-left lg:table">
          <thead className="hidden lg:table-header-group">
            <tr className="caption-3 border-b border-line">
              {["Directory", "Suggested listing", "Address", "Phone", "Website", "Last checked", "Your confirmation"].map((h) => <th key={h} scope="col" className="px-2 pb-2">{h}</th>)}
            </tr>
          </thead>
          {rows.map((r) => <Row key={r.directory} r={r} loc={loc} seen={s.seen} pending={pending} canSearch={searchable.includes(r.directory) && left > 0} />)}
        </table>
        <p className="caption-5 mt-4 text-muted">
          Suggestions come from a web search by Claude and can be wrong or out of date. GMBmirror does not open directory pages, keeps only the link, the result of the comparison and your answers, and never creates or changes a listing.
        </p>
      </section>
    </>
  );
}

const cell = "block px-2 py-1.5 align-top lg:table-cell lg:py-4";
function Cell({ label, children }: { label: string; children: React.ReactNode }) {
  return <td className={cell}><span className="flex items-start justify-between gap-4 lg:block"><span className="caption-2 shrink-0 text-muted lg:hidden">{label}</span><span className="min-w-0 text-right lg:text-left">{children}</span></span></td>;
}

function Evidence({ v, shows, checked }: { v?: CitationVerdict; shows?: string[]; checked?: boolean }) {
  if (!v) return <span className="caption-2 text-muted">-</span>;
  return (
    <>
      <span className={`badge ${VERDICT[v].tone}`}>{VERDICT[v].label}</span>
      {v !== "match" && shows?.length ? <span className="caption-5 mt-1 block text-muted [overflow-wrap:anywhere]">Shows {shows.slice(0, 2).join(", ")}</span> : null}
      {checked ? <span className="caption-2 mt-1 block text-ink">Correct, checked by you</span> : null}
    </>
  );
}

function ListingLink({ l, d, seen }: { l: CitationListing; d: Directory; seen?: Seen }) {
  return (
    <span className="min-w-0">
      <span className="title-4 block [overflow-wrap:anywhere]">{seen?.title || nameFromUrl(l.url, d)}</span>
      <a href={l.url} target="_blank" rel="noopener noreferrer nofollow" className="caption-2 text-brand underline underline-offset-2 [overflow-wrap:anywhere]" title={l.url}>
        {l.url.replace(/^https:\/\/(www\.)?/, "").replace(/^(.{44}).+$/, "$1…")}<span className="sr-only"> (opens in a new tab)</span>
      </a>
    </span>
  );
}

/** Optional: what the owner read on the listing themselves. The key starts it afresh after every saved answer. */
function OwnerCheckStep({ check, label, pending, children }: { check: CitationRow["check"]; label: string; pending: boolean; children: React.ReactNode }) {
  const [s, action, saving] = useActionState<FormState, FormData>(answerCitationAction, {});
  const [editing, setEditing] = useState(false);
  const missing = check ? ["address", "phone", "website"].filter((f) => !check.fields.some((x) => x === f)) : [];
  if (check && !check.old && !editing) return (
    <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-2" data-testid="owner-check">
      {check.fields.length || check.answer === "incorrect" ? <span className="badge">Owner verified</span> : null}
      <p className="body-6 text-muted">
        {check.fields.length ? `You checked: ${check.fields.join(" and ")}. Not checked: ${missing.join(" and ")}.` : check.answer === "incorrect" ? "You said one or more details are incorrect." : "You said you cannot verify the details."} {fmtDate(check.at)}
      </p>
      <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEditing(true)} disabled={pending}>Change what I checked</button>
    </div>
  );
  return (
    <form action={action} className="inset mb-3" data-testid="owner-check">{children}<input type="hidden" name="answer" value="check" />
      <fieldset disabled={pending || saving}>
        <legend className="title-4 float-left mb-1 w-full">Have you checked that this listing displays your correct business information?</legend>
        <p className="caption-2 clear-both mb-3 text-muted">{check?.old ? "Your business details changed since you last answered. " : ""}Optional. Open the {label} link, compare it with your real address and phone, then choose.</p>
        <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
          {CHECKS.map(([value, text]) => <SubmitButton key={value} small variant="secondary" name="check" value={value} pending="Saving">{text}</SubmitButton>)}
          {editing ? <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEditing(false)}>Keep my answer</button> : null}
        </div>
      </fieldset>
      {s.error ? <div className="mt-2"><Msg state={s} /></div> : null}
    </form>
  );
}

function Row({ r, loc, seen, pending, canSearch }: { r: CitationRow; loc: string; seen?: Record<string, Seen>; pending: boolean; canSearch: boolean }) {
  const { label, example } = DIRECTORIES[r.directory], l = r.listing, shown = l && seen?.[l.url];
  const [s, action, saving] = useActionState<FormState, FormData>(answerCitationAction, {});
  const [pasting, setPasting] = useState(false);
  const busy = pending || saving, open = r.confirmation === "waiting" || r.confirmation === "none";
  const checked = (f: "address" | "phone") => Boolean(r.check && !r.check.old && r.check.fields.includes(f));
  const hidden = (url?: string) => <><input type="hidden" name="loc" value={loc} /><input type="hidden" name="directory" value={r.directory} />{url ? <input type="hidden" name="url" value={url} /> : null}</>;
  return (
    <tbody className="block border-b border-line py-4 last:border-b-0 lg:table-row-group lg:py-0" data-testid={`citation-${r.directory}`}>
      <tr className="block lg:table-row">
        <th scope="row" className="block px-2 py-1.5 text-left align-top lg:table-cell lg:py-4">
          <span className="title-3 mr-2 text-ink lg:mr-0 lg:block">{label}</span>
          <span className={`badge lg:mt-1 ${OUTCOME[r.outcome].tone}`} data-testid="outcome">{OUTCOME[r.outcome].label}</span>
          {r.basis ? <span className="caption-2 ml-2 text-muted lg:ml-0 lg:mt-1 lg:block" data-testid="basis">{BASIS[`${r.outcome} ${r.basis}`]}</span> : null}
        </th>
        <td className={`${cell} lg:w-[26%]`}>{l ? <ListingLink l={l} d={r.directory} seen={shown} /> : <span className="caption-2 hidden text-muted lg:inline">-</span>}</td>
        <Cell label="Address"><Evidence v={l?.address} shows={shown?.pins.map((p) => `PIN ${p}`)} checked={checked("address")} /></Cell>
        <Cell label="Phone"><Evidence v={l?.phone} shows={shown?.phones} checked={checked("phone")} /></Cell>
        <Cell label="Website"><Evidence v={l?.website} shows={shown?.sites} /></Cell>
        <Cell label="Last checked"><span className="caption-2 whitespace-nowrap">{r.checkedAt ? fmtDate(r.checkedAt) : "Never"}</span></Cell>
        <Cell label="Your confirmation"><span className="caption-1">{CONFIRMATION[r.confirmation]}</span></Cell>
      </tr>
      <tr className="block lg:table-row">
        <td colSpan={7} className="block px-2 pb-1.5 pt-1 lg:table-cell lg:pb-4 lg:pt-0">
          <p className="body-6 mb-2" data-testid="reason">{r.reason}{r.searchFailed && l ? " The latest search did not work, so this is the earlier result." : ""}</p>
          {r.confirmation === "confirmed" && l ? <OwnerCheckStep key={`${l.url} ${r.check?.at} ${r.check?.old}`} check={r.check} label={label} pending={pending}>{hidden(l.url)}</OwnerCheckStep> : null}
          <div className="flex flex-wrap items-start gap-2">
            {open && l ? (
              <form action={action} className="flex flex-wrap gap-2">{hidden(l.url)}
                <SubmitButton small name="answer" value="mine" pending="Saving">This is my listing</SubmitButton>
                <SubmitButton small variant="secondary" name="answer" value="not_mine" pending="Saving">This is not my listing</SubmitButton>
              </form>
            ) : null}
            {open ? <button type="button" className="btn btn-secondary btn-sm" aria-expanded={pasting} onClick={() => setPasting(!pasting)} disabled={busy}>Paste my listing URL</button> : null}
            {open ? <form action={action}>{hidden()}<SubmitButton small variant="secondary" name="answer" value="not_listed" pending="Saving">I checked; this business is not listed</SubmitButton></form> : null}
            {r.canUndo ? <form action={action}>{hidden()}<SubmitButton small variant="ghost" name="answer" value="undo" pending="Saving">{open ? "Show rejected suggestions" : "Change my answer"}</SubmitButton></form> : null}
            {canSearch && (r.checkedAt || l) ? <button type="submit" form="citation-form" name="only" value={r.directory} className="btn btn-ghost btn-sm" disabled={busy}>{pending ? "Searching" : "Check again"}</button> : null}
          </div>
          {open && pasting ? (
            <form action={action} className="mt-3 flex max-w-xl flex-col items-start gap-2">{hidden()}<input type="hidden" name="answer" value="paste" />
              <div className="w-full"><Field label={`Your ${label} link`} name="url" required placeholder={example} defaultValue={s.values?.url} key={s.values?.url} idPrefix={`cit-${r.directory}`} /></div>
              <SubmitButton small pending="Saving">Save my link</SubmitButton>
            </form>
          ) : null}
          {s.error ? <div className="mt-2"><Msg state={s} /></div> : null}
          {r.others.length ? (
            <details className="mt-3">
              <summary className="caption-1 cursor-pointer text-brand-strong">{r.others.length} other possible {r.others.length === 1 ? "page" : "pages"}</summary>
              <ul className="mt-2 flex flex-col gap-3">
                {r.others.map((o) => (
                  <li key={o.url} className="inset flex flex-wrap items-center justify-between gap-3">
                    <ListingLink l={o} d={r.directory} seen={seen?.[o.url]} />
                    <span className="flex flex-wrap items-center gap-2">
                      <span className={`badge ${o.address === "mismatch" ? "badge-warn" : ""}`}>{o.address === "mismatch" ? "Possible old listing" : o.address === "match" ? "Possible duplicate" : "Address not verified"}</span>
                      {open ? <form action={action}>{hidden(o.url)}<SubmitButton small variant="secondary" name="answer" value="mine" pending="Saving">This is my listing</SubmitButton></form> : null}
                    </span>
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </td>
      </tr>
    </tbody>
  );
}

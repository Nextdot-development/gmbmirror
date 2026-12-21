"use client";
import { useState, useTransition } from "react";
import { ArrowDown, ArrowUp, CaretDown, Check, Copy, MagnifyingGlass, Plus, Sparkle, Star } from "@phosphor-icons/react";
import { checkKeywordsAction, keywordBusinessesAction, keywordIdeasAction, keywordPlanAction } from "@/app/actions";
import { bandOf, cleanPhrases, DEPTH, gapsOf, MAX_KEYWORDS, norm, tally, TOP, type KeywordGroup, type KeywordIdeas } from "@/lib/keywords";
import type { KeywordView } from "@/lib/places";
import type { KeywordPlan, KeywordResult } from "@/lib/types";
import { fmtDate } from "./bits";
import { GoogleMapsAttribution } from "./Places";

type Result = KeywordResult & { /** Position in the check before; undefined when it was not checked then. */ before?: number | null };
type Advice = KeywordPlan["keywords"][number];

const GROUPS: { id: KeywordGroup; title: string }[] = [
  { id: "main", title: "What you are" },
  { id: "speciality", title: "Your specialities" },
  { id: "need", title: "What people need" },
];
const LOOK = {
  top3: { box: "border-[#abefc6] bg-ok-soft text-ok", label: "Top 3" },
  top10: { box: "border-[#c7d7fe] bg-pale text-brand-strong", label: "Top 10" },
  low: { box: "border-[#fedf89] bg-warn-soft text-warn", label: "Below top 10" },
  missing: { box: "border-[#fecdca] bg-bad-soft text-bad", label: "Not found" },
} as const;

const Alert = ({ children }: { children: React.ReactNode }) => <p role="alert" className="field-error">{children}</p>;

/** Keyword competitor research: choose the searches, see the position in each, and Claude's plan. */
export function KeywordResearch({ loc, city, saved, results, at, plan, ai }: { loc: string; city: string; saved: string[]; results: Result[]; at?: string; plan?: KeywordPlan; ai: boolean }) {
  // Business names and ratings are Google content: kept in this page view only.
  const [views, setViews] = useState<KeywordView[]>([]);
  const [failed, setFailed] = useState<string[]>([]);
  const [error, setError] = useState(""), [planError, setPlanError] = useState("");
  const [checking, startCheck] = useTransition(), [planning, startPlan] = useTransition();
  const [editing, setEditing] = useState(false);

  const writePlan = () => startPlan(async () => {
    setPlanError("");
    try { setPlanError((await keywordPlanAction(loc)).error ?? ""); } catch { setPlanError("The connection was lost. Try again."); }
  });
  const check = (phrases: string[]) => startCheck(async () => {
    setError(""); setPlanError("");
    try {
      const r = await checkKeywordsAction(loc, phrases);
      if (r.error) return setError(r.error);
      setViews(r.views ?? []); setFailed(r.failed ?? []); setEditing(false);
      if (ai) writePlan();
    } catch { setError("The connection was lost. Try again."); }
  });

  const picker = <Picker loc={loc} saved={saved} ai={ai} busy={checking} error={error} onCheck={check} />;
  if (!results.length) return <section className="card" aria-labelledby="pick-h"><h2 id="pick-h" className="heading-6">Which searches should find you?</h2>{picker}</section>;

  const t = tally(results), firstWeak = results.find((r) => r.position === null || r.position > 3)?.phrase;
  const unchecked = saved.filter((p) => !results.some((r) => norm(r.phrase) === norm(p)));
  return (
    <>
      <section className="panel-soft p-6" aria-labelledby="sum-h">
        <h2 id="sum-h" className="heading-5">{plan?.headline ?? `You are in the top 10 for ${t.top10} of ${t.total} searches`}</h2>
        {plan ? <p className="body-6 mt-2 max-w-3xl">{plan.summary}</p> : null}
        <dl className="mt-5 grid grid-cols-3 gap-2 sm:gap-4" data-testid="keyword-tally">
          {([["Top 3", t.top3, "text-ok!"], ["4 to 10", t.top10 - t.top3, "text-brand!"], ["Not in top 10", t.low + t.missing, "text-bad!"]] as const).map(([label, n, tone]) => (
            <div key={label} className="flex flex-col-reverse justify-end rounded-2xl border border-line bg-surface p-3 sm:p-4">
              <dt className="caption-2 text-muted">{label}</dt>
              <dd className={`heading-4 tabular-nums ${tone}`}>{n}</dd>
            </div>
          ))}
        </dl>
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
          <p className="caption-2 text-muted">{at ? `Checked ${fmtDate(at)} in ${city}` : null}</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="btn btn-secondary btn-sm" aria-expanded={editing} onClick={() => setEditing(!editing)}>Change keywords</button>
            <button type="button" className="btn btn-primary btn-sm" disabled={checking || planning} onClick={() => check(saved)}>{checking ? "Checking Google…" : "Check again"}</button>
          </div>
        </div>
        {error && !editing ? <Alert>{error}</Alert> : null}
      </section>

      {editing ? <section className="card" aria-labelledby="pick-h"><h2 id="pick-h" className="heading-6">Change your keywords</h2>{picker}</section> : null}

      {plan ? (
        <section aria-labelledby="do-h">
          <h2 id="do-h" className="heading-6">Do this first</h2>
          <ol className="mt-4 grid gap-4 md:grid-cols-3">
            {plan.actions.map((a, i) => (
              <li key={a.title} className="card">
                <span className="kpi heading-5" aria-hidden>{i + 1}</span>
                <h3 className="title-3 mt-1">{a.title}</h3>
                <p className="body-6 mt-1 text-muted">{a.detail}</p>
              </li>
            ))}
          </ol>
        </section>
      ) : planning ? (
        <p role="status" className="card body-6 flex items-center gap-3"><Sparkle size={20} className="shrink-0 animate-pulse text-brand" aria-hidden /> Claude is working out why you rank where you do. This can take a minute.</p>
      ) : ai ? (
        <div className="card flex flex-wrap items-center justify-between gap-3">
          <div><p className="title-3">Why you rank here, and what to do</p>{planError ? <Alert>{planError}</Alert> : <p className="body-6 text-muted">Claude reads these results and writes your plan.</p>}</div>
          <button type="button" className="btn btn-primary btn-sm" disabled={checking} onClick={writePlan}><Sparkle size={18} aria-hidden /> Write my plan</button>
        </div>
      ) : null}

      <section aria-labelledby="kw-h">
        <h2 id="kw-h" className="heading-6">Your keywords</h2>
        <ul className="mt-4 flex flex-col gap-3">
          {results.map((r) => (
            <KeywordCard key={r.phrase} loc={loc} r={r} city={city} open={r.phrase === firstWeak} advice={plan?.keywords.find((k) => norm(k.phrase) === norm(r.phrase))} checked={views.find((v) => norm(v.phrase) === norm(r.phrase))} />
          ))}
          {unchecked.map((p) => (
            <li key={p} className="card flex items-center justify-between gap-3"><span className="title-3 break-words">{p}</span><span className="caption-2 text-muted">{failed.includes(p) ? "Google did not answer. Check again." : "Not checked yet"}</span></li>
          ))}
        </ul>
      </section>

      <Rivals views={views} />
      <p className="caption-2 text-muted">Positions come from Google Places results for each keyword in {city}. They are estimates: Google Maps orders results differently for each person and place.</p>
    </>
  );
}

/** Choose up to 8 searches, from Claude's suggestions or typed. */
function Picker({ loc, saved, ai, busy, error, onCheck }: { loc: string; saved: string[]; ai: boolean; busy: boolean; error: string; onCheck: (phrases: string[]) => void }) {
  const [chosen, setChosen] = useState(saved);
  const [found, setFound] = useState<KeywordIdeas>();
  const [typed, setTyped] = useState(""), [note, setNote] = useState("");
  const [finding, startFind] = useTransition();
  const has = (p: string) => chosen.some((c) => norm(c) === norm(p)), full = chosen.length >= MAX_KEYWORDS;
  const toggle = (p: string) => setChosen(has(p) ? chosen.filter((c) => norm(c) !== norm(p)) : cleanPhrases([...chosen, p]));
  const find = () => startFind(async () => {
    setNote("");
    try {
      const r = await keywordIdeasAction(loc);
      if (!r.ideas) return setNote(r.error ?? "Claude could not suggest keywords. Type your own below.");
      const { ideas } = r.ideas;
      setFound(r.ideas);
      // The most valuable ones are ticked to start with; the owner's own choice is never replaced.
      setChosen((c) => (c.length ? c : ideas.slice(0, 5).map((i) => i.phrase)));
    } catch { setNote("The connection was lost. Try again."); }
  });
  const add = () => { if (typed.trim().length > 1 && !full) { setChosen(cleanPhrases([...chosen, typed])); setTyped(""); } };
  const own = chosen.filter((c) => !found?.ideas.some((i) => norm(i.phrase) === norm(c)));

  const chip = (p: string, why?: string) => (
    <li key={p}>
      <button type="button" aria-pressed={has(p)} disabled={busy || (full && !has(p))} title={why} onClick={() => toggle(p)}
        className={`body-5 inline-flex items-center gap-2 rounded-full border px-4 py-2 text-left transition-colors disabled:cursor-not-allowed ${has(p) ? "border-brand bg-brand text-white" : "border-line-strong bg-surface hover:border-brand-soft disabled:opacity-50"}`}>
        {has(p) ? <Check size={16} weight="bold" className="shrink-0" aria-hidden /> : <Plus size={16} className="shrink-0" aria-hidden />}{p}
      </button>
    </li>
  );
  return (
    <div className="mt-2 flex flex-col gap-5">
      {ai ? (
        <div>
          <p className="body-6 text-muted">Claude works out what you do from your website and services, and suggests what your customers type.</p>
          <button type="button" className={`btn ${found || saved.length ? "btn-secondary" : "btn-primary"} mt-3`} disabled={finding || busy} onClick={find}>
            <Sparkle size={20} className={finding ? "animate-pulse" : ""} aria-hidden /> {finding ? "Reading about your business…" : found ? "Suggest again" : "Find my keywords"}
          </button>
          <p role="status" className="sr-only">{finding ? "Claude is reading about your business. This can take a minute." : ""}</p>
          {note ? <Alert>{note}</Alert> : null}
        </div>
      ) : <p className="body-6 text-muted">Type what your customers search for.</p>}

      {found ? (
        <div className="flex flex-col gap-4">
          {found.about ? <p className="inset body-6"><strong>What Claude understood:</strong> {found.about}</p> : null}
          {GROUPS.map((g) => {
            const list = found.ideas.filter((i) => i.group === g.id);
            return list.length ? <div key={g.id}><h3 className="title-4 mb-2">{g.title}</h3><ul className="flex flex-wrap gap-2">{list.map((i) => chip(i.phrase, i.why))}</ul></div> : null;
          })}
        </div>
      ) : null}
      {own.length ? <div><h3 className="title-4 mb-2">Your own</h3><ul className="flex flex-wrap gap-2">{own.map((p) => chip(p))}</ul></div> : null}

      <form onSubmit={(e) => { e.preventDefault(); add(); }}>
        <label className="label" htmlFor="own-keyword">Add your own</label>
        <div className="flex max-w-md gap-2">
          <input id="own-keyword" className="field" value={typed} maxLength={80} onChange={(e) => setTyped(e.target.value)} placeholder="For example: skin specialist" />
          <button className="btn btn-secondary" disabled={full || typed.trim().length < 2}>Add</button>
        </div>
      </form>

      <div className="flex flex-wrap items-center gap-3 border-t border-line pt-5">
        <button type="button" className="btn btn-primary" disabled={busy || finding || !chosen.length} onClick={() => onCheck(chosen)}><MagnifyingGlass size={20} aria-hidden /> {busy ? "Checking Google…" : "Check my rankings"}</button>
        <p className="caption-2 text-muted" role="status">{chosen.length} of {MAX_KEYWORDS} chosen</p>
      </div>
      {error ? <Alert>{error}</Alert> : null}
    </div>
  );
}

function Change({ now, before }: { now: number | null; before?: number | null }) {
  if (before === undefined || before === now) return null;
  const up = (now ?? DEPTH + 1) < (before ?? DEPTH + 1);
  const was = before === null ? "was not found" : `was #${before}`;
  return <span className={`caption-1 inline-flex items-center gap-1 ${up ? "text-ok" : "text-bad"}`}>{up ? <ArrowUp size={14} weight="bold" aria-hidden /> : <ArrowDown size={14} weight="bold" aria-hidden />}{up ? "Up" : "Down"}, {was}</span>;
}

function KeywordCard({ loc, r, city, advice, checked, open }: { loc: string; r: Result; city: string; advice?: Advice; checked?: KeywordView; open: boolean }) {
  const [loaded, setLoaded] = useState<KeywordView>();
  const [error, setError] = useState(""), [show, setShow] = useState(false);
  const [busy, start] = useTransition();
  const view = checked ?? loaded, look = LOOK[bandOf(r.position)], gaps = gapsOf(r.metrics).slice(0, 3);
  const reveal = () => {
    if (view) return setShow(!show);
    start(async () => {
      setError("");
      try {
        const res = await keywordBusinessesAction(loc, r.phrase);
        if (res.view) { setLoaded(res.view); setShow(true); } else setError(res.error ?? "The businesses could not be loaded.");
      } catch { setError("The connection was lost. Try again."); }
    });
  };
  return (
    <li className="card p-0!" data-testid="keyword-card">
      <details className="group" open={open}>
        <summary className="flex cursor-pointer list-none items-center gap-4 rounded-[20px] p-4 sm:p-5 [&::-webkit-details-marker]:hidden">
          <span className={`grid h-14 w-14 shrink-0 place-items-center rounded-2xl border ${look.box}`}>
            <span className="heading-6 tabular-nums" aria-hidden>{r.position ? `#${r.position}` : "–"}</span>
            <span className="sr-only">{r.position ? `Position ${r.position}` : `Not in the first ${DEPTH}`}</span>
          </span>
          <span className="min-w-0 flex-1">
            <span className="title-2 block break-words">{r.phrase}</span>
            <span className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1"><span className="caption-1 text-muted">{look.label}</span><Change now={r.position} before={r.before} /></span>
          </span>
          <CaretDown size={20} className="shrink-0 text-muted transition-transform group-open:rotate-180" aria-hidden />
        </summary>
        <div className="flex flex-col gap-4 border-t border-line p-4 sm:p-5">
          {gaps.length ? (
            <div><h3 className="title-4 mb-2">Where the businesses shown are ahead</h3><ul className="flex flex-wrap gap-2">{gaps.map((g) => <li key={g.metric} className="badge badge-warn">{g.text}</li>)}</ul></div>
          ) : r.compared ? <p className="body-6 text-muted">You match or beat most of the businesses shown on reviews, rating and profile details.{r.position === null || r.position > TOP ? " What your profile and website say you offer may matter more here." : ""}</p> : null}
          {bandOf(r.position) !== "top3" && view?.commonType && view.category && view.category.same * 4 <= view.category.of && view.commonType.label !== view.you.type && view.commonType.count * 2 >= view.commonType.of ? (
            <p className="body-6"><strong>Different category.</strong> {view.commonType.count} of {view.commonType.of} are listed on Google as “{view.commonType.label}”{view.you.type ? <>, you as “{view.you.type}”</> : null}.</p>
          ) : null}
          {advice ? (
            <div className="grid gap-4 sm:grid-cols-2">
              <div><h3 className="title-4">Why</h3><p className="body-6 mt-1 text-muted">{advice.why}</p></div>
              <div><h3 className="title-4">What to do</h3><p className="body-6 mt-1">{advice.next}</p></div>
            </div>
          ) : null}
          {advice?.service ? <ServiceText service={advice.service} /> : null}
          <div>
            <button type="button" className="btn btn-secondary btn-sm" aria-expanded={Boolean(view && show)} disabled={busy} onClick={reveal}>{busy ? "Asking Google…" : view && show ? "Hide the top 10" : "See the top 10"}</button>
            {error ? <Alert>{error}</Alert> : null}
          </div>
          {view && show ? <TopTen view={view} city={city} /> : null}
        </div>
      </details>
    </li>
  );
}

function ServiceText({ service }: { service: NonNullable<Advice["service"]> }) {
  const [note, setNote] = useState("");
  const copy = async () => {
    try { await navigator.clipboard.writeText(`${service.name}\n${service.description}`); setNote("Copied"); } catch { setNote("Copying is blocked in this browser."); }
  };
  return (
    <div className="inset">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="title-4">Service to add to your Google profile</h3>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => void copy()}><Copy size={18} aria-hidden /> <span role="status">{note || "Copy"}</span></button>
      </div>
      <p className="title-3 mt-1">{service.name}</p>
      <p className="body-6 mt-1">{service.description}</p>
      <p className="hint">Written by Claude. Add it only if you offer this service.</p>
    </div>
  );
}

const Score = ({ rating, reviews }: { rating?: number; reviews: number }) => (
  <span className="caption-1 flex shrink-0 items-center gap-1 tabular-nums">
    {rating ? <><Star size={14} weight="fill" className="text-star" aria-hidden /><span className="sr-only">Rating </span>{rating.toFixed(1)} <span className="text-muted">({reviews.toLocaleString("en-IN")}<span className="sr-only"> reviews</span>)</span></> : <span className="text-muted">No reviews</span>}
  </span>
);

function TopTen({ view, city }: { view: KeywordView; city: string }) {
  const row = (p: KeywordView["you"], rank: string, mine: boolean) => (
    <li key={p.id} className={`flex items-center gap-3 px-3 py-2.5 ${mine ? "bg-pale" : ""}`}>
      <span className="title-4 w-6 shrink-0 text-center tabular-nums text-muted">{rank}</span>
      <span className="min-w-0 flex-1"><span className="body-5 block break-words">{p.name}{mine ? <span className="badge badge-accent ml-2">You</span> : null}</span>{p.type ? <span className="caption-5 text-muted">{p.type}</span> : null}</span>
      <Score rating={p.rating} reviews={p.reviews} />
    </li>
  );
  const inList = view.list.some((p) => p.id === view.you.id);
  return (
    <div>
      <ol aria-label={`Top ${TOP} for ${view.phrase} in ${city}`} className="divide-y divide-line overflow-hidden rounded-2xl border border-line">
        {view.list.map((p, i) => row(p, String(i + 1), p.id === view.you.id))}
        {inList ? null : row(view.you, view.position ? String(view.position) : "–", true)}
      </ol>
      <GoogleMapsAttribution />
    </div>
  );
}

/** The businesses shown above the owner for the most keywords. Only right after a check, because their names are not kept. */
function Rivals({ views }: { views: KeywordView[] }) {
  const count = new Map<string, { p: KeywordView["you"]; n: number }>();
  for (const v of views) for (const p of v.list.slice(0, v.position ? v.position - 1 : TOP)) if (p.id !== v.you.id) count.set(p.id, { p, n: (count.get(p.id)?.n ?? 0) + 1 });
  const top = [...count.values()].filter((x) => x.n > 1).sort((a, b) => b.n - a.n).slice(0, 3), you = views[0]?.you;
  if (!top.length || !you) return null;
  return (
    <section className="card" aria-labelledby="rivals-h">
      <h2 id="rivals-h" className="heading-6">Above you most often</h2>
      <ul className="mt-4 divide-y divide-line">
        {top.map(({ p, n }) => (
          <li key={p.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-3"><span className="min-w-0"><span className="title-3 block break-words">{p.name}</span><span className="caption-2 text-muted">Above you for {n} of {views.length} keywords</span></span><Score rating={p.rating} reviews={p.reviews} /></li>
        ))}
        <li className="flex items-center justify-between gap-4 py-3"><span className="title-3">You</span><Score rating={you.rating} reviews={you.reviews} /></li>
      </ul>
      <p className="hint">Names are shown right after a check and are not saved.</p>
      <GoogleMapsAttribution />
    </section>
  );
}

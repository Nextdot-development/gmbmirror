"use client";
import { useEffect, useRef, useState, useTransition } from "react";
import { CaretDown, Storefront, X } from "@phosphor-icons/react";
import { readScanAction } from "@/app/actions";
import { averagePosition, conclusive, failedCount, foundCount, GRID_MAX_KM, gridOffsets, gridPattern, gridRange, gridSize, gridSpacingKm, measuredCount, notFoundCount, overlap, previousOf, scanHeadline, seriesKey, top3Count } from "@/lib/grid";
import type { CompetitorNames } from "@/lib/competitor-names";
import type { GridLeader, GridScan } from "@/lib/types";

/* Four plain states. Every tile also prints its number or a cross, so colour is never the only signal. */
const BANDS = [
  { label: "Top 3", cls: "bg-ok text-white", has: (r: number) => r <= 3 },
  { label: "4 to 10", cls: "bg-star text-ink", has: (r: number) => r > 3 && r <= 10 },
  { label: "11 to 20", cls: "bg-[#fdba8c] text-ink", has: (r: number) => r > 10 },
];
const MISSING = "bg-[#fbd5d1] text-bad";
const NO_ANSWER = "border border-dashed border-line-strong bg-surface text-muted";

/** What one spot shows. A failed request is not "not found", and neither is ever given a position. */
function cell(x: GridScan, i: number): { rank?: number; failed?: boolean; label: string; cls: string } {
  const r = x.ranks[i], p = x.points?.[i];
  if (p?.status === "failed") return { failed: true, label: "no answer from Google, not measured", cls: NO_ANSWER };
  if (r === null) return { label: p?.count === undefined ? "not showing" : `not showing in ${p.count} results`, cls: MISSING };
  return { rank: r, label: `position ${r}`, cls: BANDS.find((b) => b.has(r))!.cls };
}

/** "1.5 km north-east" of the business. */
function whereIs(o: { row: number; col: number }, stepKm: number): string {
  if (!o.row && !o.col) return "At your business";
  const dir = [o.row > 0 ? "north" : o.row < 0 ? "south" : "", o.col > 0 ? "east" : o.col < 0 ? "west" : ""].filter(Boolean).join("-");
  return `${(Math.hypot(o.row, o.col) * stepKm).toFixed(1)} km ${dir}`;
}

/** Green when `now` is better than `before` (higher by default). */
const trend = (now: number, before: number) => (now === before ? "text-muted" : now > before ? "text-ok" : "text-bad");
const series = (x: GridScan) => `“${x.keyword}”, ${gridRange(x)}, ${gridSize(x)} x ${gridSize(x)}`;
const CENTRE: Record<NonNullable<GridScan["centreSource"]>, string> = {
  gbp: "your Business Profile's map position", listing: "your public Google listing's map position", owner: "the location you confirmed",
};

/** ▲ when a point moved up since the previous scan of the same series, ▼ when it moved down. Only where both were measured. */
function CellChange({ scan, previous, i }: { scan: GridScan; previous: GridScan; i: number }) {
  if (scan.points?.[i]?.status === "failed" || previous.points?.[i]?.status === "failed") return null;
  const now = scan.ranks[i], before = previous.ranks[i];
  const better = now !== null && (before === null || now < before);
  const worse = before !== null && (now === null || now > before);
  if (!better && !worse) return null;
  return <span className="caption-5 leading-none">{better ? "▲" : "▼"} {before ?? "new"}</span>;
}

/** The area around the business as coloured tiles: green where it shows up, red with a cross where it does not. */
function GridMap({ scan, previous }: { scan: GridScan; previous?: GridScan }) {
  const size = gridSize(scan);
  const step = scan.maxKm ? gridSpacingKm(scan.maxKm, size) : scan.radiusKm ?? 1;
  const at = gridOffsets(size);
  const legend = [
    ...BANDS.map((b) => ({ label: b.label, cls: b.cls, n: scan.ranks.filter((r) => r !== null && b.has(r)).length })),
    { label: "Not showing", cls: MISSING, n: notFoundCount(scan) },
    ...(failedCount(scan) ? [{ label: "No answer", cls: NO_ANSWER, n: failedCount(scan) }] : []),
  ];
  const side = "caption-4 flex items-center justify-center text-muted";
  return (
    <div>
      <div className="grid grid-cols-[16px_minmax(0,1fr)_16px] grid-rows-[20px_auto_20px] gap-1">
        <span aria-hidden className={`${side} col-start-2`}>North</span>
        <span aria-hidden className={`${side} col-start-1 row-start-2 rotate-180 [writing-mode:vertical-rl]`}>West</span>
        <div className={`col-start-2 row-start-2 grid gap-1.5 ${size === 5 ? "grid-cols-5" : "grid-cols-3"}`} role="img" data-testid="rank-grid" data-points={scan.ranks.length}
          aria-label={`Visibility grid: ${scan.ranks.map((_, i) => cell(scan, i).label).join(", ")}; row by row from the north-west, the centre is your business`}>
          {scan.ranks.map((_, i) => {
            const c = cell(scan, i), centre = !at[i].row && !at[i].col;
            return (
              <div key={i} data-status={scan.points?.[i]?.status} title={`${whereIs(at[i], step)}: ${c.label}`}
                className={`relative flex aspect-square min-w-0 flex-col items-center justify-center rounded-xl ${c.cls} ${centre ? "ring-2 ring-brand ring-offset-2" : ""}`}>
                {centre ? <span className="caption-3 absolute -top-2.5 inline-flex items-center gap-0.5 rounded-full bg-brand px-1.5 py-0.5 leading-none text-white"><Storefront size={12} weight="fill" aria-hidden />You</span> : null}
                {c.rank ? <span className="heading-6 tabular-nums">{c.rank}</span> : c.failed ? <span className="title-3">?</span> : <X size={18} weight="bold" aria-hidden />}
                {previous ? <CellChange scan={scan} previous={previous} i={i} /> : null}
              </div>
            );
          })}
        </div>
        <span aria-hidden className={`${side} col-start-3 row-start-2 [writing-mode:vertical-rl]`}>East</span>
        <span aria-hidden className={`${side} col-start-2 row-start-3`}>South</span>
      </div>
      <ul className="caption-4 mt-3 flex flex-wrap justify-center gap-2 text-ink-soft" aria-label="Spots by position">
        {legend.filter((l) => l.n).map((l) => (
          <li key={l.label} className="inline-flex items-center gap-1.5"><span aria-hidden className={`h-3.5 w-3.5 rounded ${l.cls}`} />{l.label}: <strong>{l.n}</strong></li>
        ))}
      </ul>
    </div>
  );
}

const VERDICT = {
  strong: { t: "Showing up well", c: "text-ok", s: "var(--color-ok)", b: "bg-ok-soft" },
  visible: { t: "Showing up, not at the top", c: "text-warn", s: "var(--color-star)", b: "bg-warn-soft" },
  patchy: { t: "Showing up in a few spots", c: "text-warn", s: "var(--color-star)", b: "bg-warn-soft" },
  barely: { t: "Barely showing up", c: "text-bad", s: "var(--color-bad)", b: "bg-bad-soft" },
  absent: { t: "Not showing up", c: "text-bad", s: "var(--color-bad)", b: "bg-bad-soft" },
};

/** The whole scan in one look: a ring with the share of spots where the business shows up, and a verdict. */
function Verdict({ scan, previous }: { scan: GridScan; previous?: GridScan }) {
  const n = measuredCount(scan), found = foundCount(scan), top3 = top3Count(scan), avg = averagePosition(scan);
  const level = gridPattern(scan).level;
  const v = VERDICT[level === "patchy" && found * 5 < n ? "barely" : level];
  const both = previous ? overlap(scan, previous) : undefined;
  const gain = both?.points ? foundCount(both.now) - foundCount(both.before) : null;
  const top = both?.points ? top3Count(both.now) - top3Count(both.before) : null;
  const diff = (d: number) => (d === 0 ? "no change" : `${d > 0 ? "▲ +" : "▼ "}${d}`);
  const c = 2 * Math.PI * 42;
  return (
    <div className={`flex items-center gap-4 rounded-2xl p-4 sm:gap-5 ${v.b}`} data-testid="verdict">
      <div className="relative h-24 w-24 shrink-0">
        <svg viewBox="0 0 100 100" className="h-full w-full -rotate-90" aria-hidden>
          <circle cx="50" cy="50" r="42" fill="none" stroke="#fff" strokeWidth="11" />
          {found ? <circle cx="50" cy="50" r="42" fill="none" stroke={v.s} strokeWidth="11" strokeLinecap="round" strokeDasharray={`${(found / n) * c} ${c}`} /> : null}
        </svg>
        <p className="absolute inset-0 flex flex-col items-center justify-center"><span className="heading-5 leading-none">{found}</span><span className="caption-5 text-muted">of {n}</span></p>
      </div>
      <div className="min-w-0">
        <p className={`heading-6 ${v.c}`}>{v.t}</p>
        <p className="caption-2 mt-0.5 text-ink-soft">Seen at {found} of {n} spots{found ? `, top 3 at ${top3}` : ""}{avg === null ? "" : `, average #${avg}`}</p>
        {gain !== null && top !== null && previous ? (
          <p className="caption-2 mt-1" data-testid="scan-change">
            <span className="text-muted">Since {new Date(previous.at).toLocaleDateString("en-IN", { day: "numeric", month: "short" })}: </span>
            <span className={trend(gain, 0)}>seen {diff(gain)}</span><span className="text-muted">, </span><span className={trend(top, 0)}>top 3 {diff(top)}</span>
          </p>
        ) : null}
      </div>
    </div>
  );
}

/** Claude's reading of the scan: asked for automatically once after a new scan, or with the button for an earlier one. */
function Reading({ scan, readNow, onPhrase }: { scan: GridScan; readNow: boolean; onPhrase: (k: string) => void }) {
  const [error, setError] = useState<string>();
  const [pending, start] = useTransition();
  const asked = useRef(false);
  const r = scan.reading;
  const ask = () => start(async () => {
    setError(undefined);
    setError((await readScanAction(scan.id)).error);
  });
  useEffect(() => {
    if (!readNow || r || asked.current || !conclusive(scan)) return;
    asked.current = true;
    ask();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [readNow, r]);
  return (
    <div className="panel-soft p-4 sm:p-5" data-testid="scan-reading" aria-busy={pending}>
      <h3 className="title-2">{r?.headline ?? scanHeadline(scan)}</h3>
      {r ? (
        <>
          <ol className="mt-3 flex flex-col gap-2" aria-label="What to do first">
            {r.actions.map((a, i) => (
              <li key={a.title}>
                <details className="group rounded-xl border border-line bg-surface">
                  <summary className="body-4 flex cursor-pointer list-none items-center gap-3 px-3 py-2.5 [&::-webkit-details-marker]:hidden">
                    <span aria-hidden className="caption-3 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-brand text-white">{i + 1}</span>
                    <span className="min-w-0 flex-1">{a.title}</span>
                    <CaretDown size={14} weight="bold" className="shrink-0 text-muted transition-transform group-open:rotate-180" aria-hidden />
                  </summary>
                  <p className="caption-2 px-3 pb-3 pl-12 text-ink-soft">{a.detail}</p>
                </details>
              </li>
            ))}
          </ol>
          {r.phrases.length ? (
            <div className="mt-4 flex flex-wrap items-center gap-2">
              <span className="caption-4 text-muted">Try next:</span>
              {r.phrases.map((p) => <button key={p.phrase} type="button" title={p.why} className="badge badge-accent cursor-pointer text-left hover:border-brand" onClick={() => onPhrase(p.phrase)} aria-label={`Use the phrase ${p.phrase}`}>{p.phrase}</button>)}
            </div>
          ) : null}
          <details className="caption-2 mt-4 text-muted">
            <summary className="cursor-pointer font-medium text-brand-strong">Why this is happening</summary>
            <p className="mt-2 text-ink-soft">{r.meaning}</p>
            <p className="caption-5 mt-2">Written by Claude from this scan&apos;s counts and your own business details. An interpretation, not data from Google.</p>
          </details>
        </>
      ) : pending ? (
        <div className="mt-3" role="status">
          <p className="caption-2 text-muted">Claude is working out what to fix first…</p>
          <div aria-hidden className="mt-3 flex flex-col gap-2"><span className="skeleton h-3 w-full" /><span className="skeleton h-3 w-11/12" /><span className="skeleton h-3 w-2/3" /></div>
        </div>
      ) : conclusive(scan) ? (
        <div className="mt-2">
          <p className="caption-2 text-muted" role={error ? "status" : undefined}>{error ?? "Claude can tell you what to fix first."}</p>
          <button type="button" className="btn btn-secondary btn-sm mt-3" onClick={ask}>{error ? "Try again" : "What should I fix?"}</button>
        </div>
      ) : <p className="caption-2 mt-2 text-muted">Google answered at too few points to draw conclusions. Run the scan again.</p>}
    </div>
  );
}

/** The latest scan: the tiles, the verdict, what to fix, who shows up instead, and earlier scans. */
export function ScanResult({ scans, readNow, live, onPhrase }: { scans: GridScan[]; readNow: boolean; /** Competitor counts, only right after this scan. */ live?: GridLeader[]; onPhrase: (k: string) => void }) {
  const latest = scans[0], previous = previousOf(scans, latest);
  return (
    <div className="mt-5 border-t border-line pt-5">
      <p className="title-3">&ldquo;{latest.keyword}&rdquo; <span className="caption-2 whitespace-nowrap text-muted">{new Date(latest.at).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" })}</span></p>
      <div className="mt-4 grid items-start gap-6 lg:grid-cols-[minmax(0,420px)_minmax(0,1fr)]">
        <div className="mx-auto w-full max-w-[420px]"><GridMap scan={latest} previous={previous} /></div>
        <div className="flex min-w-0 flex-col gap-4">
          <Verdict scan={latest} previous={previous} />
          <Reading key={latest.id} scan={latest} readNow={readNow} onPhrase={onPhrase} />
        </div>
      </div>
      <GridCompetitors latest={latest} live={live} />
      <details className="caption-2 mt-6 border-t border-line pt-4 text-muted">
        <summary className="cursor-pointer font-medium text-brand-strong">How this is measured, and earlier scans</summary>
        <p className="mt-2">
          We search Google Places for your phrase from {latest.ranks.length} spots, {gridRange(latest)}. A number is your position in the results there (at most 20). A cross means Google answered and you were not in those results; your position is not known.
          {failedCount(latest) ? ` ? means Google did not answer, so ${failedCount(latest)} of ${latest.ranks.length} spots were not measured.` : ""}
          {latest.centreSource ? ` The middle is ${CENTRE[latest.centreSource]}.` : ""}
        </p>
        <p className="mt-2">This is an estimate of local visibility. These are not Google Maps rankings or Google Business Profile data, and real searchers may see different results.</p>
        {!latest.source ? <p className="mt-2">This scan was made before the grid was fixed at {GRID_MAX_KM} km and before the Google API behind each scan was recorded, so it is not compared with other scans.</p> : null}
        <KeywordMovement scans={scans} />
        {scans.length > 1 ? (
          <ul className="mt-4 flex flex-col gap-1" aria-label="Earlier scans">
            {scans.slice(1, 8).map((x) => {
              const found = x.ranks.filter((r): r is number => r !== null);
              return <li key={x.id}>{new Date(x.at).toLocaleDateString("en-IN")}: {series(x)}, in the results at {found.length} of {measuredCount(x)} points{found.length ? `, best #${Math.min(...found)}` : ""}</li>;
            })}
          </ul>
        ) : null}
      </details>
    </div>
  );
}

/**
 * The businesses most often in the top 3 around the owner. Right after a scan (`live`): one bar each with its counts,
 * next to the owner. Later: names only, because only place IDs are stored, never counts or positions. Names are asked for once per scan, from /api/local-visibility/competitor-names, and kept for this page
 * view only; after a failure they are asked for again only when the owner presses the button.
 */
function GridCompetitors({ latest, live }: { latest: GridScan; live?: GridLeader[] }) {
  const [names, setNames] = useState<Record<string, string>>({});
  const [gone, setGone] = useState<string[]>([]);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(true);
  const askedFor = useRef<string>(undefined);
  const current = useRef(latest.id);
  const missing = (latest.leaders ?? []).filter((l) => !names[l.id] && !gone.includes(l.id)).length;
  const load = async () => {
    const scanId = latest.id;
    setBusy(true);
    setError(undefined);
    let r: Partial<CompetitorNames>;
    try {
      const res = await fetch("/api/local-visibility/competitor-names", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ scanId }) });
      r = await res.json();
    } catch {
      r = { error: "The names could not be loaded. Check your connection and try again." };
    }
    setNames((cur) => ({ ...cur, ...r.names }));
    setGone((cur) => [...new Set([...cur, ...(r.gone ?? [])])]);
    // A newer scan has asked meanwhile: its answer decides what the list says.
    if (current.current !== scanId) return;
    setError(r.error);
    setBusy(false);
  };
  useEffect(() => {
    current.current = latest.id;
    if (askedFor.current === latest.id) return;
    askedFor.current = latest.id;
    if (missing) load(); else setBusy(false);
    // Once per scan, never on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [latest.id]);
  if (!latest.leaders?.length) return null;
  const points = measuredCount(latest), found = foundCount(latest);
  const bar = (n: number, cls: string) => (
    <span aria-hidden className="block h-3 overflow-hidden rounded-full bg-surface-3"><span className={`block h-full rounded-full ${cls}`} style={{ width: `${points ? Math.min(100, (n / points) * 100) : 0}%` }} /></span>
  );
  const row = "grid grid-cols-[28px_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 px-2 py-2.5 sm:grid-cols-[28px_minmax(0,240px)_minmax(0,1fr)_150px]";
  return (
    <div className="mt-6 border-t border-line pt-5" data-testid="grid-competitors">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div><h3 className="title-2">Who shows up around you</h3><p className="caption-2 text-muted">{live ? `Spots where each business is seen, out of ${points}` : "Seen most often in the top 3 in this scan. Counts are shown right after a scan and are not saved."}</p></div>
        {missing ? <button type="button" className="btn btn-secondary btn-sm" onClick={load} disabled={busy} aria-busy={busy}>{busy ? "Loading names" : error ? "Try again" : "Show names"}</button> : null}
      </div>
      <p role="status" className="sr-only">{busy && missing ? "Loading business names from Google" : ""}</p>
      {error ? <p role="alert" className="field-error">{error}</p> : null}
      <ul className="mt-3 flex flex-col" aria-label="Businesses in this grid">
        {(live ?? latest.leaders).map((l, i) => {
          const name = names[l.id], n = live?.[i];
          return (
            <li key={l.id} data-leader={l.id} className={row}>
              <span aria-hidden className="caption-3 flex h-7 w-7 items-center justify-center rounded-full bg-pale text-brand-strong">{n ? i + 1 : <Storefront size={15} />}</span>
              {name ? <span className="body-5 truncate" data-name title={name}>{name}</span>
                : gone.includes(l.id) ? <span className="body-5 truncate text-muted">No longer on Google</span>
                : busy ? <span className="skeleton h-4 w-40 max-w-full" aria-label="Loading name" role="img" />
                : <span className="body-5 truncate text-muted">Name not loaded</span>}
              {n ? (
                <>
                  <span className="order-last col-span-2 col-start-2 sm:order-none sm:col-span-1 sm:col-start-auto">{bar(n.found, "bg-brand-soft")}</span>
                  <span className="caption-2 whitespace-nowrap text-right"><strong>{n.found}</strong> <span className="text-muted">avg #{n.avg}</span></span>
                </>
              ) : null}
            </li>
          );
        })}
        {live ? <li className={`${row} rounded-xl bg-pale font-semibold`} data-you>
          <span aria-hidden className="flex h-7 w-7 items-center justify-center rounded-full bg-brand text-white"><Storefront size={15} weight="fill" /></span>
          <span className="body-4 truncate">You</span>
          <span className="order-last col-span-2 col-start-2 sm:order-none sm:col-span-1 sm:col-start-auto">{bar(found, "bg-brand")}</span>
          <span className="caption-2 whitespace-nowrap text-right"><strong>{found}</strong> <span className="text-muted">{found ? `avg #${averagePosition(latest)}` : "not seen"}</span></span>
        </li> : null}
      </ul>
    </div>
  );
}

/** Latest result per search phrase, with the change since the scan before it. Only scans that can fairly be compared. */
function KeywordMovement({ scans }: { scans: GridScan[] }) {
  const groups = new Map<string, GridScan[]>();
  for (const x of scans) if (x.source) groups.set(seriesKey(x), [...(groups.get(seriesKey(x)) ?? []), x]);
  if (groups.size < 2 && ![...groups.values()].some((g) => g.length > 1)) return null;
  return (
    <div className="mt-4 overflow-x-auto">
      <h3 className="title-4 mb-1">Your search phrases</h3>
      <table className="caption-1 w-full min-w-[420px] text-left" aria-label="Movement per search phrase">
        <thead><tr className="text-muted"><th className="py-1 pr-3 font-medium">Phrase</th><th className="pr-3 font-medium">In the results at</th><th className="pr-3 font-medium">Average position</th><th className="font-medium">Since the scan before</th></tr></thead>
        <tbody>
          {[...groups.values()].map((g) => {
            const a = g[0], b = previousOf(g, a);
            const both = b ? overlap(a, b) : undefined;
            const now = averagePosition(a);
            const x = both ? averagePosition(both.now) : null, y = both ? averagePosition(both.before) : null;
            const move = x !== null && y !== null ? Math.round((y - x) * 10) / 10 : null;
            const pts = both ? foundCount(both.now) - foundCount(both.before) : 0;
            return (
              <tr key={a.id} className="border-t border-line" data-keyword={a.keyword}>
                <td className="py-1 pr-3">&ldquo;{a.keyword}&rdquo;, {gridRange(a)}</td>
                <td className="pr-3">{foundCount(a)} of {measuredCount(a)} points</td>
                <td className="pr-3">{now === null ? "not found" : `#${now}`}</td>
                <td className={move === null && !b ? "text-muted" : (move ?? 0) > 0 || pts > 0 ? "text-ok" : (move ?? 0) < 0 || pts < 0 ? "text-bad" : "text-muted"}>
                  {!b ? "First scan" : move === null ? (pts ? `${pts > 0 ? "+" : ""}${pts} points found` : "Not found either time") : move === 0 && !pts ? "No change" : `${move > 0 ? "▲ up" : move < 0 ? "▼ down" : "same average"} ${Math.abs(move) || ""}${pts ? `, ${pts > 0 ? "+" : ""}${pts} points found` : ""}`}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

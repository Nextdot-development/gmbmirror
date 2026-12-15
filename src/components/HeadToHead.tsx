import { Camera, ChatCircleText, Check, Clock, Globe, Phone, Star, X } from "@phosphor-icons/react/dist/ssr";
import type { CompetitorMetricName, CompetitorSnapshot } from "@/lib/types";
import { fmtDate } from "./bits";

const METRICS: Record<CompetitorMetricName, { label: string; icon: typeof Star }> = {
  rating: { label: "Rating", icon: Star }, reviews: { label: "Reviews", icon: ChatCircleText }, photos: { label: "Photos", icon: Camera },
  website: { label: "Website", icon: Globe }, phone: { label: "Phone", icon: Phone }, hours: { label: "Opening hours", icon: Clock },
};

/** The last comparison as one bar per measure: green = businesses you are ahead of, grey = level, red = ahead of you. */
export function HeadToHead({ snap }: { snap: CompetitorSnapshot }) {
  const rows = snap.metrics.filter((m) => m.known > 0);
  return (
    <div className="mb-4" data-testid="head-to-head">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="title-3">{snap.position ? <>You are <span className="text-brand">#{snap.position}</span> in this list</> : <span className="text-bad">You are not in the top {snap.compared}</span>}</p>
        <p className="caption-5 flex flex-wrap gap-x-3 text-muted">
          {[["bg-ok", "You lead"], ["bg-line-strong", "Level"], ["bg-bad", "They lead"]].map(([c, t]) => <span key={t} className="inline-flex items-center gap-1.5"><span aria-hidden className={`h-2.5 w-2.5 rounded-full ${c}`} />{t}</span>)}
          <span>{fmtDate(snap.at)}</span>
        </p>
      </div>
      <ul className="mt-3 grid gap-3 md:grid-cols-2" aria-label="You against competitors">
        {rows.map((m) => {
          const M = METRICS[m.metric], level = Math.max(0, m.known - m.ahead - m.behind);
          const w = (n: number) => ({ width: `${(n / m.known) * 100}%` });
          return (
            <li key={m.metric} className="inset flex items-center gap-3">
              <M.icon size={22} className="shrink-0 text-brand" aria-hidden />
              <div className="min-w-0 flex-1">
                <div className="caption-2 flex items-baseline justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 font-semibold">{M.label}
                    {m.youHave === undefined ? null : m.youHave ? <Check size={14} weight="bold" className="text-ok" aria-label="you have it" /> : <X size={14} weight="bold" className="text-bad" aria-label="you do not have it" />}
                  </span>
                  <span className={m.ahead > m.behind ? "text-bad" : m.behind > m.ahead ? "text-ok" : "text-muted"}>
                    {m.ahead > m.behind ? `${m.ahead} of ${m.known} ahead of you` : m.behind ? `You lead ${m.behind} of ${m.known}` : "Level"}
                  </span>
                </div>
                <div aria-hidden className="mt-1.5 flex h-2.5 gap-0.5 overflow-hidden rounded-full">
                  {([["bg-ok", m.behind], ["bg-line-strong", level], ["bg-bad", m.ahead]] as const).map(([c, n]) => (n ? <span key={c} className={c} style={w(n)} /> : null))}
                </div>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

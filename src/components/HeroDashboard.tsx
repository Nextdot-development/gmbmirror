import { ChatCircleText, Gauge, MapTrifold, Megaphone, Sparkle, Star, WhatsappLogo } from "@phosphor-icons/react/dist/ssr";

/**
 * Homepage hero: a still of the GMBmirror dashboard, built from the same parts the app uses (Google connection, a review
 * with Claude's draft reply, the Google profile score, review request counts, a post waiting for approval).
 * Sample data only, and labelled as such. Every label matches the product's own wording; no Google performance
 * figures are shown, because the product does not report them.
 * Motion is CSS only (no JavaScript): parts enter one after another and the draft is written word by word. With
 * reduced motion every part is shown as it ends.
 */
const REVIEW = "Clean clinic and the doctor explained every step before starting. The wait was longer than my appointment time.";
const DRAFT = "Thank you for your kind words, and for your patience. We are sorry about the wait and are working to keep appointments on time.";
const NAV = [
  { icon: Gauge, label: "Dashboard" },
  { icon: ChatCircleText, label: "Reviews", on: true },
  { icon: WhatsappLogo, label: "Review Requests" },
  { icon: Megaphone, label: "Posts" },
  { icon: MapTrifold, label: "Local visibility" },
];

const step = (n: number) => ({ "--d": `${200 + n * 140}ms` }) as React.CSSProperties;

function Stars({ n }: { n: number }) {
  return (
    <span className="inline-flex gap-px" aria-hidden>
      {[1, 2, 3, 4, 5].map((i) => <Star key={i} size={12} weight="fill" className={i <= n ? "text-star" : "text-line"} />)}
    </span>
  );
}

export function HeroDashboard() {
  const words = DRAFT.split(" ");
  return (
    <figure
      className="hd relative mx-auto w-full min-w-0 max-w-[680px] lg:max-w-none"
      aria-label="Sample of the GMBmirror dashboard for a dental clinic in Pune: Google profile connected, a new review with an AI reply draft waiting for approval, the Google profile score, review requests from the last 30 days and a post waiting for approval."
    >
      <div aria-hidden className="overflow-hidden rounded-[18px] border border-line bg-surface shadow-[0_1px_2px_rgba(16,24,40,0.05),0_32px_64px_-32px_rgba(23,73,214,0.35)]">
        {/* Top bar: the location being managed and its Google connection */}
        <div className="flex items-center gap-3 border-b border-line bg-surface-2/60 px-4 py-2.5">
          <span className="flex gap-1.5"><i className="h-2.5 w-2.5 rounded-full bg-line" /><i className="h-2.5 w-2.5 rounded-full bg-line" /><i className="h-2.5 w-2.5 rounded-full bg-line" /></span>
          <span className="caption-2 min-w-0 truncate text-ink-soft"><span className="font-semibold text-ink">Shree Dental Care</span> · Kothrud, Pune</span>
          <span className="hd-in badge badge-ok ml-auto shrink-0 gap-1.5" style={step(0)}>
            <span className="hd-dot relative inline-block h-1.5 w-1.5 rounded-full bg-ok" /> Google connected
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-[148px_minmax(0,1fr)]">
          {/* The app's own menu, shortened */}
          <nav className="hidden flex-col gap-0.5 border-r border-line p-2.5 sm:flex">
            {NAV.map(({ icon: I, label, on }) => (
              <span key={label} className={`flex items-center gap-2 whitespace-nowrap rounded-lg px-2 py-1.5 caption-5 ${on ? "nav-on" : "text-ink-soft"}`}>
                <I size={14} weight={on ? "fill" : "regular"} className={`shrink-0 ${on ? "text-brand" : "text-brand-soft"}`} /> {label}
              </span>
            ))}
          </nav>

          <div className="grid min-w-0 grid-cols-1 gap-3 p-3 sm:p-4 md:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
            {/* A review and Claude's draft */}
            <section className="hd-in flex flex-col rounded-xl border border-line" style={step(1)}>
              <div className="flex items-center justify-between border-b border-line px-3 py-2">
                <span className="caption-4 text-ink">Reviews</span>
                <span className="caption-5 text-muted">2 need a reply</span>
              </div>
              <div className="p-3">
                <div className="flex items-center gap-2">
                  <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-surface-3 caption-5 text-brand-strong">G</span>
                  <span className="caption-5 min-w-0 truncate text-muted">Google · 2 days ago</span>
                  <span className="ml-auto shrink-0"><Stars n={4} /></span>
                </div>
                <p className="caption-2 mt-2 text-ink">{REVIEW}</p>
              </div>
              <div className="hd-in mx-3 mb-3 rounded-lg border border-violet-line bg-violet-soft/70 p-3" style={step(3)}>
                <p className="caption-5 flex items-center gap-1.5 font-semibold text-violet-strong"><Sparkle size={12} weight="fill" className="text-violet" /> Drafted by Claude</p>
                <p className="caption-2 mt-1.5 text-ink">
                  {words.map((w, i) => <span key={i} className="hd-word" style={{ "--w": `${1100 + i * 55}ms` } as React.CSSProperties}>{w} </span>)}
                </p>
                <div className="hd-in mt-2.5 flex flex-wrap items-center gap-x-2 gap-y-1" style={{ "--d": `${1300 + words.length * 55}ms` } as React.CSSProperties}>
                  <span className="rounded-md border border-line bg-surface px-2 py-0.5 caption-5 text-ink-soft">Edit</span>
                  <span className="rounded-md bg-brand px-2 py-0.5 caption-5 text-white">Approve</span>
                  <span className="caption-5 text-muted">Not published until you approve</span>
                </div>
              </div>
              <div className="mt-auto flex items-center gap-2 border-t border-line px-3 py-2">
                <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-surface-3 caption-5 text-brand-strong">G</span>
                <span className="caption-5 min-w-0 truncate text-muted">Google · 5 days ago</span>
                <span className="ml-auto shrink-0"><Stars n={5} /></span>
              </div>
            </section>

            <div className="flex flex-col gap-3">
              {/* Google profile score (the product's own 0 to 100 audit) */}
              <section className="hd-in rounded-xl border border-line p-3" style={step(2)}>
                <p className="caption-4 text-ink">Google profile score</p>
                <p className="mt-1 flex items-baseline gap-1"><span className="heading-6 kpi">82</span><span className="caption-5 text-muted">/ 100</span></p>
                <div className="meter mt-2"><span className="hd-grow" style={{ width: "82%" }} /></div>
                <p className="caption-5 mt-2 text-muted">Next: add opening hours for holidays</p>
              </section>

              {/* Review requests: the product's two counts, last 30 days */}
              <section className="hd-in rounded-xl border border-line p-3" style={step(4)}>
                <p className="caption-4 text-ink">Review requests <span className="font-normal text-muted">· 30 days</span></p>
                <div className="mt-2 grid grid-cols-2 gap-2">
                  <p><span className="title-2 block text-ink">14</span><span className="caption-5 block leading-tight text-muted">Requests initiated</span></p>
                  <p><span className="title-2 block text-ink">6</span><span className="caption-5 block leading-tight text-muted">Review-link clicks</span></p>
                </div>
              </section>

              {/* A post waiting for approval */}
              <section className="hd-in hidden rounded-xl border border-line p-3 sm:block" style={step(5)}>
                <div className="flex items-center justify-between">
                  <p className="caption-4 text-ink">Post</p>
                  <span className="badge">Draft</span>
                </div>
                <p className="caption-2 mt-1.5 text-ink">We are open on Sunday, 29 December, from 10 am to 2 pm for check-ups and cleaning.</p>
                <p className="caption-5 mt-2 text-muted">Ready for your approval</p>
              </section>
            </div>
          </div>
        </div>
      </div>
      <figcaption className="caption-5 mt-3 text-center text-muted">Sample data. Your own reviews, posts and figures appear after you connect.</figcaption>
    </figure>
  );
}

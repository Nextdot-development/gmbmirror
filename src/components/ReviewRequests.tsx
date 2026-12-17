"use client";
import { useActionState, useCallback, useEffect, useRef, useState } from "react";
import { Copy, WhatsappLogo, X } from "@phosphor-icons/react";
import { newReviewCodeAction, recordShareEventAction, saveReviewMessageAction, syncReviewCodesAction, type FormState } from "@/app/actions";
import { listKey, readList, writeList, type Row } from "@/lib/review-list";
import { COUNT_DAYS, fillMessage, indianMobile, maskPhone, whatsappUrl } from "@/lib/review-requests";
import { Msg, SubmitButton } from "./ui";

type Counts = { requests: number; clicks: number } | null;
type Props = {
  userId: string; loc: string; business: string; healthcare: boolean; who: string;
  /** The message with its placeholders, and whether it is the owner's own. */
  template: string; custom: boolean;
  /** The direct Google review link, and the address tracked links start with ("https://gmbmirror.com/r/"). */
  link: string; tracked: string; counts: Counts;
  reviews: { value: string; note: string };
};

const time = (iso: string) => new Date(iso).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" });

/**
 * One customer at a time: name, number, consent, Open WhatsApp. The person presses Send in WhatsApp.
 *
 * Privacy: the name, number and filled-in message exist only here and in localStorage (review-list.ts). Server actions
 * below get the location and random codes only. The two fields have no `name`, so that not even a form sent before
 * this code has loaded could carry them to the server.
 */
export function ReviewRequests(p: Props) {
  const key = listKey(p.userId, p.loc);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [counts, setCounts] = useState(p.counts);
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [consent, setConsent] = useState(false);
  const [errors, setErrors] = useState<{ name?: string; phone?: string; consent?: string }>({});
  /** The number the "already on today's list" warning is about. */
  const [repeat, setRepeat] = useState<string>();
  const [note, setNote] = useState<string>();
  const [code, setCode] = useState<string | null>(null);
  const asking = useRef(false), syncing = useRef(false), again = useRef(false);

  const save = useCallback((next: Row[]) => {
    if (!writeList(key, next)) setNote("This browser does not allow saving, so today's list disappears when you close the page.");
    setRows(next);
  }, [key]);

  /** Tells the server which codes were opened, and reads which links were clicked. Codes only. */
  const sync = useCallback(async (list: Row[]) => {
    const codes = list.flatMap((r) => (r.code && !r.clicked ? [r.code] : []));
    if (!codes.length) return;
    if (syncing.current) { again.current = true; return; }
    syncing.current = true;
    try {
      const r = await syncReviewCodesAction(p.loc, codes.slice(0, 500));
      if (!r) return;
      setCounts(r.counts);
      // Only rows still there: one may have been removed, or the day changed, in the meantime.
      const now = readList(key);
      if (now.some((x) => !x.clicked && x.code && r.clicked.includes(x.code))) save(now.map((x) => (x.code && r.clicked.includes(x.code) ? { ...x, clicked: true } : x)));
    } catch { /* Offline: tried again when the page is next looked at. */ } finally { syncing.current = false; }
    // A request opened while this one was running.
    if (again.current) { again.current = false; void sync(readList(key)); }
  }, [key, p.loc, save]);

  // The list as this browser has it: on opening, when coming back from WhatsApp, from another tab, and after midnight.
  useEffect(() => {
    const load = () => { const l = readList(key); setRows(l); return l; };
    const back = () => { if (document.visibilityState === "visible") void sync(load()); };
    const other = (e: StorageEvent) => { if (e.key === key) load(); };
    back();
    const minute = setInterval(load, 60_000);
    document.addEventListener("visibilitychange", back);
    window.addEventListener("focus", back);
    window.addEventListener("storage", other);
    return () => {
      clearInterval(minute);
      document.removeEventListener("visibilitychange", back);
      window.removeEventListener("focus", back);
      window.removeEventListener("storage", other);
    };
  }, [key, sync]);

  /** The code is fetched when the form is first used: asking after the click would let phones block the WhatsApp tab. */
  async function prepare() {
    if (code || asking.current) return;
    asking.current = true;
    try { setCode(await newReviewCodeAction(p.loc)); } catch { /* The direct Google link is used. */ } finally { asking.current = false; }
  }

  const messageFor = (customer: string | undefined, c?: string | null) => fillMessage(p.template, { business: p.business, link: c ? p.tracked + c : p.link, customer });

  function open(e: React.FormEvent) {
    e.preventDefault();
    const customer = name.trim().replace(/\s+/g, " "), number = indianMobile(phone);
    const bad = {
      ...(customer ? {} : { name: `Enter the ${p.who}'s name.` }),
      ...(number ? {} : { phone: "Enter a 10-digit Indian mobile number, for example 98765 43210." }),
      ...(consent ? {} : { consent: `Ask the ${p.who} first, then tick this box.` }),
    };
    setErrors(bad);
    setNote(undefined);
    if (!number || Object.keys(bad).length) return;
    const today = readList(key);
    if (today.some((r) => r.phone === number) && repeat !== number) { setRepeat(number); return; }

    const a = document.createElement("a");
    a.href = whatsappUrl(number, messageFor(customer, code));
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.click();

    const next: Row[] = [{ at: new Date().toISOString(), name: customer, phone: number, ...(code ? { code } : {}) }, ...today];
    save(next);
    if (code) void sync(next);
    else void recordShareEventAction("whatsapp_opened").catch(() => undefined);
    setCode(null); setName(""); setPhone(""); setConsent(false); setRepeat(undefined);
    setNote(`WhatsApp opened for ${customer}. Press Send there. If it did not open, use Copy message in the list below.`);
  }

  async function copyFor(r: Row) {
    try {
      await navigator.clipboard.writeText(messageFor(r.name, r.code));
      setNote(`Message for ${r.name} copied. Paste it into their WhatsApp chat.`);
    } catch { setNote("Copying is blocked in this browser."); }
  }

  const known = repeat && rows?.find((r) => r.phone === repeat);
  return (
    <>
      <section className="card" aria-labelledby="rr-new">
        <h2 id="rr-new" className="heading-6">Ask for a review</h2>
        <div className="mt-4 grid gap-6 lg:grid-cols-2">
          <form onSubmit={open} onFocus={() => void prepare()} noValidate autoComplete="off" className="flex flex-col gap-4" data-testid="review-request-form">
            <div>
              <label htmlFor="rr-name" className="label">{p.healthcare ? "Patient" : "Customer"} name</label>
              <input id="rr-name" className="field" autoComplete="off" maxLength={60} value={name} onChange={(e) => setName(e.target.value)} aria-invalid={Boolean(errors.name)} aria-describedby={errors.name ? "rr-name-e" : undefined} />
              {errors.name ? <p id="rr-name-e" className="field-error">{errors.name}</p> : null}
            </div>
            <div>
              <label htmlFor="rr-phone" className="label">WhatsApp number</label>
              <input id="rr-phone" className="field" type="tel" inputMode="tel" autoComplete="off" maxLength={24} placeholder="98765 43210" value={phone} onChange={(e) => { setPhone(e.target.value); setRepeat(undefined); }} aria-invalid={Boolean(errors.phone)} aria-describedby={errors.phone ? "rr-phone-e" : undefined} />
              {errors.phone ? <p id="rr-phone-e" className="field-error">{errors.phone}</p> : null}
            </div>
            <div>
              <label className="body-6 flex cursor-pointer items-start gap-3">
                <input type="checkbox" className="mt-1 h-5 w-5 shrink-0 accent-accent" checked={consent} onChange={(e) => setConsent(e.target.checked)} aria-invalid={Boolean(errors.consent)} aria-describedby={errors.consent ? "rr-consent-e" : "rr-optout"} />
                <span>The {p.who} agreed to get this message on WhatsApp.</span>
              </label>
              {errors.consent ? <p id="rr-consent-e" className="field-error">{errors.consent}</p> : null}
              <p id="rr-optout" className="caption-2 mt-2 rounded-xl bg-warn-soft p-3 text-warn">
                Do not message anyone who said no or asked you to stop. GMBmirror cannot remember this after today, so keep your own note.
              </p>
            </div>
            {known ? (
              <p role="alert" className="caption-1 rounded-xl bg-warn-soft p-3 text-warn">
                This number is already on today&apos;s list ({known.name}, {time(known.at)}). Only continue if the first message was not sent.
              </p>
            ) : null}
            <button type="submit" className="btn btn-primary w-full" disabled={rows === null}>
              <WhatsappLogo size={20} weight="fill" aria-hidden /> {known ? "Open WhatsApp anyway" : "Open WhatsApp"}
            </button>
            {note ? <p role="status" className="caption-1 text-brand-strong">{note}</p> : null}
            <p className="caption-2 text-muted">You press Send in WhatsApp yourself. We cannot see whether a message was sent or delivered.</p>
          </form>
          <div className="min-w-0">
            <h3 className="label">Message preview</h3>
            <p className="body-6 whitespace-pre-wrap rounded-2xl border border-line bg-ok-soft p-4 [overflow-wrap:anywhere]" data-testid="message-preview">
              {messageFor(name.trim().replace(/\s+/g, " ") || `(${p.who}'s name)`, code)}
            </p>
            <MessageEditor loc={p.loc} template={p.template} custom={p.custom} healthcare={p.healthcare} who={p.who} />
          </div>
        </div>
      </section>

      <section className="card" aria-labelledby="rr-today">
        <h2 id="rr-today" className="heading-6">Today&apos;s list</h2>
        <p className="caption-2 mt-1 text-muted">Kept only in this browser. It is cleared when you log out, or when GMBmirror is next opened on another day.</p>
        {!rows?.length ? (
          <p className="body-6 mt-4 text-muted" data-testid="empty-list">{rows ? `Nobody yet today. Add your first ${p.who} above.` : "Loading"}</p>
        ) : (
          <ul className="mt-4 flex flex-col gap-2" aria-label="Today's list">
            {rows.map((r) => (
              <li key={r.at} className="inset flex flex-wrap items-center gap-x-4 gap-y-2">
                <div className="min-w-0 flex-1 basis-40">
                  <p className="title-3 [overflow-wrap:anywhere]">{r.name}</p>
                  <p className="caption-2 text-muted">{maskPhone(r.phone)}, {time(r.at)}</p>
                </div>
                <span className={`badge ${r.clicked ? "badge-ok" : "badge-accent"}`}>{r.clicked ? "Link Clicked" : "WhatsApp Opened"}</span>
                <span className="flex gap-1">
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => void copyFor(r)} aria-label={`Copy message for ${r.name}`}><Copy size={18} aria-hidden /> Copy message</button>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => save(readList(key).filter((x) => x.at !== r.at))} aria-label={`Remove ${r.name}`}><X size={18} aria-hidden /> Remove</button>
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="rr-counts">
        <h2 id="rr-counts" className="heading-6">Last {COUNT_DAYS} days</h2>
        <dl className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3" data-testid="review-counts">
          {([
            ["Requests initiated", counts ? String(counts.requests) : "-", counts ? "WhatsApp opened from this page" : "Link tracking is not available right now"],
            ["Review-link clicks", counts ? String(counts.clicks) : "-", "Links opened at least once. Approximate, and not the same as reviews."],
            ["New Google reviews", p.reviews.value, p.reviews.note],
          ] as const).map(([label, n, hint]) => (
            <div key={label} className="card !p-4"><dt className="caption-1 text-muted">{label}</dt><dd><span className="heading-5 kpi">{n}</span><span className="caption-5 block text-muted">{hint}</span></dd></div>
          ))}
        </dl>
      </section>
    </>
  );
}

/** The one message every customer gets. Saved for the business, so it must never hold a customer's details. */
function MessageEditor({ loc, template, custom, healthcare, who }: { loc: string; template: string; custom: boolean; healthcare: boolean; who: string }) {
  const [s, action] = useActionState<FormState, FormData>(saveReviewMessageAction, {});
  return (
    <details className="mt-3" data-testid="message-editor">
      <summary className="caption-1 cursor-pointer text-brand">Change the message</summary>
      <form action={action} className="mt-3 flex flex-col gap-3">
        <input type="hidden" name="loc" value={loc} />
        <div>
          <label htmlFor="rr-message" className="label">Message for every {who}</label>
          <textarea key={s.values?.reviewMessage ?? template} id="rr-message" name="reviewMessage" className="field" rows={7} maxLength={500} defaultValue={s.values?.reviewMessage ?? template} aria-describedby="rr-message-h" />
          <p id="rr-message-h" className="hint">
            {"{customer}"}, {"{name}"} and {"{link}"} become the {who}&apos;s name, your business name and the review link. This text is saved for your business, so never type a {who}&apos;s name or number here.{healthcare ? " Leave out treatments, departments and any health detail." : ""}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <SubmitButton small pending="Saving">Save message</SubmitButton>
          {custom ? <button type="submit" name="standard" value="1" className="btn btn-ghost btn-sm">Use the standard message</button> : null}
        </div>
      </form>
      <Msg state={s} />
    </details>
  );
}

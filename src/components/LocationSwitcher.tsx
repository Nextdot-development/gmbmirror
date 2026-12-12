"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { switchLocationAction } from "@/app/actions";
import type { LocationSummary } from "@/lib/types";

export type SwitcherLocation = LocationSummary & { name: string };

const STATUS: Record<LocationSummary["status"], { t: string; c: string }> = {
  connected: { t: "Google connected", c: "badge-ok" },
  reconnect: { t: "Reconnect needed", c: "badge-bad" },
  choose: { t: "Choose a Google location", c: "badge-warn" },
  lost: { t: "No access on Google", c: "badge-bad" },
  none: { t: "Google not connected", c: "badge-warn" },
};

const TYPES: Record<string, string> = { PERSONAL: "Personal", ORGANIZATION: "Organization", LOCATION_GROUP: "Location group", USER_GROUP: "User group" };

/** Tabs of the same browser hear about a switch, so a page left open never acts on the business it no longer shows. */
const CHANNEL = "gmbmirror-location";

const place = (l: SwitcherLocation) => [l.googleTitle && l.googleTitle !== l.name ? l.googleTitle : null, l.city || l.googleAddress].filter(Boolean).join(" · ");

/**
 * The business the whole dashboard shows. One location: shown as the current one. Several: a searchable list,
 * grouped by Google Business Profile account. Each choice is a plain form, so switching also works without JavaScript.
 */
export function LocationSwitcher({ locations, active }: { locations: SwitcherLocation[]; active: string }) {
  const router = useRouter();
  const [q, setQ] = useState("");
  const box = useRef<HTMLDetailsElement>(null);
  const current = locations.find((l) => l.id === active) ?? locations[0];

  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    const ch = new BroadcastChannel(CHANNEL);
    ch.onmessage = (e) => {
      if (typeof e.data === "string" && e.data !== active) router.refresh();
    };
    return () => ch.close();
  }, [active, router]);

  const groups = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const hit = (l: SwitcherLocation) => !needle || [l.name, l.googleTitle, l.city, l.googleAddress, l.account].some((x) => x?.toLowerCase().includes(needle));
    const out = new Map<string, SwitcherLocation[]>();
    for (const l of locations.filter(hit)) {
      const key = l.account ? `${l.account}${l.accountType && TYPES[l.accountType] ? ` · ${TYPES[l.accountType]}` : ""}` : "Not linked to a Google account";
      out.set(key, [...(out.get(key) ?? []), l]);
    }
    return [...out.entries()];
  }, [locations, q]);

  if (!current) return null;
  const announce = (loc: string) => {
    if (typeof BroadcastChannel === "undefined") return;
    const ch = new BroadcastChannel(CHANNEL);
    ch.postMessage(loc);
    ch.close();
  };

  if (locations.length === 1) {
    return (
      <div className="px-1 md:px-2" data-testid="location-switcher">
        <p className="caption-2 text-muted">Business</p>
        <Current l={current} />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-1 px-1 md:px-2" data-testid="location-switcher">
      <details ref={box} className="group relative" onKeyDown={(e) => {
        if (e.key === "Escape" && box.current?.open) {
          box.current.open = false;
          box.current.querySelector("summary")?.focus();
        }
      }}>
        <summary className="inset flex cursor-pointer list-none items-start justify-between gap-2 !p-2.5" aria-label={`Business: ${current.name}. Switch business`}>
          <Current l={current} />
          <span aria-hidden className="caption-2 mt-0.5 text-muted transition-transform group-open:rotate-180">▾</span>
        </summary>
        <div className="card absolute left-0 right-0 z-30 mt-1 flex max-h-[70vh] flex-col gap-2 overflow-auto !p-2 shadow-lg md:w-[300px]" role="group" aria-label="Your businesses">
          {locations.length > 4 ? (
            <>
              <label htmlFor="loc-search" className="sr-only">Search businesses</label>
              <input id="loc-search" type="search" className="field !py-1.5 text-sm" placeholder="Search by name, city or account" value={q} onChange={(e) => setQ(e.target.value)} autoComplete="off" />
            </>
          ) : null}
          {groups.length === 0 ? <p className="caption-2 p-2 text-muted">No business matches “{q}”.</p> : null}
          {groups.map(([account, items]) => (
            <div key={account} role="group" aria-label={account} className="flex flex-col gap-1">
              <p className="caption-5 px-2 pt-1 text-muted">{account}</p>
              {items.map((l) => (
                <form key={l.id} action={switchLocationAction} onSubmit={() => announce(l.id)}>
                  <input type="hidden" name="loc" value={l.id} />
                  <button type="submit" aria-current={l.id === active ? "true" : undefined} data-loc={l.id}
                    className={`flex w-full flex-col items-start gap-1 rounded-lg px-2 py-2 text-left hover:bg-surface-2 ${l.id === active ? "bg-surface-2" : ""}`}>
                    <span className="body-5 w-full break-words">{l.name}{l.id === active ? <span className="sr-only"> (showing now)</span> : null}</span>
                    {place(l) ? <span className="caption-2 w-full break-words text-muted">{place(l)}</span> : null}
                    <span className={`badge ${STATUS[l.status].c}`}>{STATUS[l.status].t}</span>
                  </button>
                </form>
              ))}
            </div>
          ))}
          <Link href="/app/locations" className="caption-2 border-t border-line px-2 pt-2 text-brand underline-offset-2 hover:underline">All locations and Refresh businesses</Link>
        </div>
      </details>
    </div>
  );
}

function Current({ l }: { l: SwitcherLocation }) {
  return (
    <span className="flex min-w-0 flex-col gap-0.5" data-testid="current-business">
      <span className="body-5 break-words">{l.name}</span>
      {place(l) ? <span className="caption-2 break-words text-muted">{place(l)}</span> : null}
      <span className="caption-2 flex items-center gap-1.5 text-muted">
        <span aria-hidden className={`inline-block size-2 rounded-full ${l.status === "connected" ? "bg-ok" : l.status === "reconnect" || l.status === "lost" ? "bg-bad" : "bg-warn"}`} />
        {STATUS[l.status].t}
      </span>
    </span>
  );
}

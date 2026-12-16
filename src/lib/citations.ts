/**
 * Citation Audit: the rules. Claude's web search finds pages and quotes them; every verdict is decided here, from the
 * quoted text, and only the owner can say that a listing is theirs or that they are not listed. No server imports:
 * the page, the server and the tests share this file.
 */
import type { Business, BusinessType, CitationAudit, CitationListing, CitationRecord, CitationVerdict, Directory, OwnerCheck, OwnerCheckAnswer } from "./types";

type Info = { label: string; domain: string; healthcareOnly?: boolean; optional?: boolean; example: string };
export const DIRECTORIES: Record<Directory, Info> = {
  justdial: { label: "Justdial", domain: "justdial.com", example: "https://www.justdial.com/City/Business-Name/…_BZDET" },
  facebook: { label: "Facebook", domain: "facebook.com", example: "https://www.facebook.com/yourbusiness" },
  practo: { label: "Practo", domain: "practo.com", healthcareOnly: true, example: "https://www.practo.com/city/clinic/your-clinic" },
  sulekha: { label: "Sulekha", domain: "sulekha.com", optional: true, example: "https://www.sulekha.com/your-business-contact-address" },
};
export const isDirectory = (s: unknown): s is Directory => typeof s === "string" && Object.hasOwn(DIRECTORIES, s);
export const directoriesFor = (type: BusinessType) => (Object.keys(DIRECTORIES) as Directory[]).filter((d) => !DIRECTORIES[d].healthcareOnly || type === "healthcare");

/**
 * Which directories may be searched. CITATION_SEARCH: unset or "on" = all, "off" = none, or a list such as
 * "facebook,practo" = only those. Anything else switches the search off, so a typo never searches more than intended.
 */
export function searchableDirectories(setting: string | undefined): Directory[] {
  const v = setting?.trim().toLowerCase();
  if (!v || v === "on") return Object.keys(DIRECTORIES) as Directory[];
  return v.split(",").map((s) => s.trim()).filter(isDirectory);
}

/** The details being checked. `city` is used to search and to tell another branch from an old address. */
export type Reference = { name: string; aliases?: string[]; address: string; city: string; phone?: string; website?: string };
/** quotes: text the search quoted from the page. claims: what Claude wrote with that page as its source. Neither is stored. */
export type FoundPage = { url: string; title: string; quotes: string[]; claims: string[] };
/** What the quotes showed, for the screen right after a search. Never stored. */
export type Seen = { title: string; phones: string[]; pins: string[]; sites: string[] };

/* ---------------- Links ---------------- */

export function onDirectory(url: string, d: Directory): boolean {
  try {
    const u = new URL(url), domain = DIRECTORIES[d].domain;
    return u.protocol === "https:" && !u.username && !u.port && (u.hostname === domain || u.hostname.endsWith(`.${domain}`));
  } catch {
    return false;
  }
}

/** A page about one business, as opposed to a category list, a post or a photo. */
export function isListing(url: string, d: Directory): boolean {
  if (!onDirectory(url, d)) return false;
  const p = new URL(url).pathname;
  if (d === "justdial") return /_BZDET/i.test(p);
  if (d === "practo") return /^\/[^/]+\/(clinic|hospital|diagnostics?)\/[^/]+/.test(p);
  if (d === "sulekha") return /-contact-address$/.test(p) || /^\/profile\/[^/]+/.test(p);
  return p.length > 1 && !/^\/(login|help|policies|search|home\.php)/.test(p) && !/\/(posts|photos?|videos?|reels?|groups|events|watch|story\.php|permalink\.php|photo\.php|hashtag|media|share|sharer|public|marketplace)(\/|$)/.test(p);
}

/** The same page with or without www, a trailing slash, a fragment or tracking parameters. */
export function cleanUrl(url: string): string {
  const u = new URL(url);
  const id = u.pathname === "/profile.php" ? u.searchParams.get("id") : null;
  return `https://${u.hostname.toLowerCase()}${u.pathname.replace(/\/+$/, "")}${id ? `?id=${encodeURIComponent(id)}` : ""}`;
}
const samePage = (a: string, b: string) => {
  const key = (s: string) => cleanUrl(s).replace(/^https:\/\/(www|m|web)\./, "https://").toLowerCase();
  return key(a) === key(b);
};

/** A link the owner pasted: on the directory, and a page about one business. Nothing is opened. */
export function pastedUrl(raw: string, d: Directory): { url: string } | { error: string } {
  const { label, example } = DIRECTORIES[d];
  const url = raw.trim().replace(/^http:\/\//i, "https://").replace(/^(?!https?:\/\/)(?=\S+\.\S)/i, "https://");
  if (!url || url.length > 500 || !onDirectory(url, d)) return { error: `Paste a ${label} link, for example ${example}` };
  if (!isListing(url, d)) return { error: `That link is not a ${label} listing page. Open your listing and copy its address, for example ${example}` };
  return { url: cleanUrl(url) };
}

/** A readable name from the link itself, for when the page title (which is not stored) is no longer on screen. */
export function nameFromUrl(url: string, d: Directory): string {
  const parts = decodeURIComponentSafe(new URL(url).pathname).split("/").filter(Boolean);
  const slug = d === "justdial" ? (parts[1] ?? "").split(/-(?:Opposite|Opp|Near|Above|Below|Behind|Next|Beside)-/i)[0]
    : d === "practo" ? parts[2] ?? ""
    : d === "sulekha" ? (parts[0] === "profile" ? parts[1] ?? "" : (parts[0] ?? "").replace(/-contact-address$/, ""))
    : parts[0] === "p" ? (parts[1] ?? "").replace(/-\d+$/, "") : parts[0] === "profile.php" ? "" : parts[0] ?? "";
  const name = slug.replace(/[-_]+/g, " ").trim();
  return name ? name.replace(/\b[a-z]/g, (c) => c.toUpperCase()) : `${DIRECTORIES[d].label} page`;
}
const decodeURIComponentSafe = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };

/* ---------------- Reading values out of quoted text ---------------- */

const list = (s: string) => new Set(s.split(" "));
const plain = (s: string) => s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/&/g, " and ").replace(/['’`]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
const FILLER = list("the and of for in at a an pvt ltd private limited llp near me best contact address justdial practo sulekha facebook home page no shop floor opp opposite off road rd street st main cross first second 1st 2nd 3rd india");
const STATES = list("andhra pradesh arunachal assam bihar chhattisgarh goa gujarat haryana himachal jharkhand karnataka kerala madhya maharashtra manipur meghalaya mizoram nagaland odisha orissa punjab rajasthan sikkim tamil nadu telangana tripura uttar uttarakhand bengal west");
/** Words many businesses share: they never show on their own that a page is about this business. */
const GENERIC = list("dental dentist clinic clinics hospital hospitals hotel hotels restaurant restaurants cafe salon salons spa skin hair plastic surgery center centre care multispeciality multispecialty speciality store stores shop silk silks sarees saree eye health laser");
const words = (s: string) => new Set(plain(s).split(" ").filter((w) => w.length > 1 && !FILLER.has(w)));
const ownWords = (s: string) => plain(s).split(" ").filter((w) => !GENERIC.has(w) && !FILLER.has(w));
const share = (want: Set<string>, have: Set<string>) => (want.size ? [...want].filter((w) => have.has(w)).length / want.size : 0);
/** "West End" and "Westend" are the same name; "Venkat" and "Venkataram" are not, so only whole words are joined. */
const sameJoined = (name: string, title: string) => {
  const n = ownWords(name).join(""), t = ownWords(title);
  return n.length >= 5 && t.some((_, i) => t.some((_, j) => j >= i && t.slice(i, j + 1).join("") === n));
};

/** Cities known by two names. */
const CITY_NAMES = ["bengaluru bangalore", "mumbai bombay", "kolkata calcutta", "chennai madras", "kozhikode calicut", "gurugram gurgaon", "mysuru mysore", "prayagraj allahabad", "puducherry pondicherry",
  "thiruvananthapuram trivandrum", "kochi cochin", "vadodara baroda", "varanasi banaras", "mangaluru mangalore", "visakhapatnam vizag"].map((s) => s.split(" "));
const cityWords = (city: string) => new Set([...words(city)].flatMap((w) => CITY_NAMES.find((c) => c.includes(w)) ?? [w]));

/** Indian numbers without country code, trunk zero or punctuation: 10 digits. Toll-free numbers (1800, 1860) are kept whole. */
export function phonesIn(text: string): string[] {
  const out = new Set<string>();
  // Runs of digit groups ("+91 44 4040 1066"): take the groups that together make one number, then go on after them.
  for (const run of text.matchAll(/\d+(?:[\s().-]{1,2}\d+)*/g)) {
    const g = run[0].split(/\D+/);
    for (let i = 0; i < g.length; i++) {
      for (let j = Math.min(g.length, i + 5); j > i; j--) {
        const n = g.slice(i, j).join("");
        const ten = /^(?:1800|1860)\d{6,7}$/.test(n) ? n : n.replace(/^(?:0{1,2}91|91(?=\d{10}$)|0)/, "");
        if (ten !== n || n.length === 10 ? /^[2-9]\d{9}$/.test(ten) || ten.startsWith("18") : /^18[06]0\d{6,7}$/.test(n)) { out.add(ten); i = j - 1; break; }
      }
    }
  }
  return [...out];
}

/** PIN codes. No PIN ends in 000, but round numbers of followers do. */
export const pinsIn = (text: string) => [...new Set([...text.matchAll(/(?<![\d+,.])([1-9]\d{2})\s?(\d{3})(?!\d)(?!\s?\d{4})/g)].map((m) => m[1] + m[2]))].filter((p) => !p.endsWith("000"));

const hostOf = (s: string) => {
  try { return new URL(/^https?:/i.test(s) ? s : `https://${s}`).hostname.replace(/^www\./, "").toLowerCase(); } catch { return ""; }
};
/** Directories, social networks and mail: never the business's own website. */
const OTHER_HOSTS = /(^|\.)(justdial|practo|sulekha|facebook|fb|instagram|twitter|x|youtube|linkedin|google|whatsapp|wa|gmail|yahoo|bit|jdmagicbox|akamaized)\.[a-z.]+$/;
export const sitesIn = (text: string) =>
  [...new Set([...text.replace(/\S+@\S+/g, " ").matchAll(/(?:https?:\/\/)?(?:[a-z0-9-]+\.)+(?:com|in|org|net|co|health|clinic|restaurant)(?:\.in)?\b/gi)].map((m) => hostOf(m[0])).filter((h) => h && !OTHER_HOSTS.test(h)))];

/** The title without the directory's own wording ("… in Greames Road,Chennai - Hospitals near me in Chennai - Justdial"). */
export const titleName = (title: string) =>
  title.replace(/\s*[|:]\s*(practo|facebook).*$/i, "").replace(/\s+-\s+(justdial|best|hospitals|clinics|restaurants|.* near me).*$/i, "").replace(/\s+(near me\s+)?in\s+[A-Z][^]*$/, "").replace(/,\s*(clinic|hospital|multi-?special\w*).*$/i, "").trim();

/** Text that looks like part of an address, so "an address we could not match" is never reported as "not shown". */
const ADDRESS_LIKE = /\b(road|rd|street|lane|marg|nagar|colony|floor|sector|cross|avenue|plot|block|landmark|building|chowk|bazaar|layout|phase)\b/i;
/** The house number: the numbers in the first part of the address that has any ("No. 41 (old 18), College Road" = 41, 18). */
const houseNumbers = (address: string) => address.split(",").map((p) => plain(p).split(" ").filter((w) => /^\d{1,5}$/.test(w))).find((n) => n.length) ?? [];

/* ---------------- Comparing ---------------- */

export type Compared = CitationListing & { seen: Seen; rank: number; keep: boolean };

/** One page against the owner's details. Only quoted text can give a match or a difference. */
export function compare(ref: Reference, page: FoundPage): Compared {
  const quoted = page.quotes.join("\n"), said = page.claims.join("\n"), title = titleName(page.title);
  const tw = words(title);
  const nameScore = Math.max(...[ref.name, ...(ref.aliases ?? [])].map((n) => {
    const all = words(n), own = new Set([...all].filter((w) => !GENERIC.has(w)));
    if (!own.size) return share(all, tw);
    return sameJoined(n, title) ? 1 : share(own, tw);
  }));
  const name: CitationVerdict = nameScore >= 0.75 ? "match" : nameScore >= 0.4 ? "unverified" : "mismatch";

  const refPin = pinsIn(ref.address).at(-1), pins = pinsIn(`${quoted}\n${page.title}`), city = cityWords(ref.city);
  const want = new Set([...words(ref.address)].filter((w) => !city.has(w) && !STATES.has(w) && w !== refPin));
  const have = words(quoted), street = share(want, have), pinOk = Boolean(refPin && pins.includes(refPin));
  // The same street and PIN with another house number is not the same address.
  const house = houseNumbers(refPin ? ref.address.replace(new RegExp(`${refPin.slice(0, 3)}\\s?${refPin.slice(3)}`), "") : ref.address);
  const numbers = new Set(plain(quoted).split(" ")), houseOk = !house.length || house.some((n) => numbers.has(n));
  const address: CitationVerdict = refPin && pins.length && !pinOk ? "mismatch"
    : houseOk && ((pinOk && street >= 0.4) || street >= 0.65) ? "match"
    : pinOk || pins.length || street >= 0.2 || ADDRESS_LIKE.test(quoted) || ADDRESS_LIKE.test(said) && share(want, words(said)) >= 0.4 ? "unverified" : "not_shown";

  const phones = phonesIn(quoted), mine = phonesIn(ref.phone ?? "");
  const phone: CitationVerdict = phones.some((p) => mine.includes(p)) ? "match" : phones.length ? (mine.length ? "mismatch" : "unverified") : phonesIn(said).length ? "unverified" : "not_shown";

  const sites = sitesIn(quoted), home = ref.website ? hostOf(ref.website) : "";
  const website: CitationVerdict = home && sites.some((h) => h === home || h.endsWith(`.${home}`) || home.endsWith(`.${h}`)) ? "match" : sites.length ? (home ? "mismatch" : "unverified") : sitesIn(said).length ? "unverified" : "not_shown";

  // Worth showing to the owner: the name, and no sign that it is a branch in another city; or part of the name with a second sign.
  const here = !city.size || [...words(`${quoted} ${page.title} ${page.url}`)].some((w) => city.has(w));
  const keep = name === "match" ? address !== "mismatch" || here : name === "unverified" && (address === "match" || phone === "match");
  const rank = (name === "match" ? 40 : 0) + (address === "match" ? 40 : address === "mismatch" ? -30 : 0) + (phone === "match" ? 15 : 0) + (website === "match" ? 5 : 0) + street;
  return { url: cleanUrl(page.url), name, address, phone, website, seen: { title, phones, pins, sites }, rank, keep };
}

/** The pages worth showing, best first. Pages that are not listings on this directory are dropped. */
export function suggestions(ref: Reference, pages: FoundPage[], d: Directory): Compared[] {
  return pages.filter((p) => isListing(p.url, d)).map((p) => compare(ref, p)).filter((c) => c.keep).sort((a, b) => b.rank - a.rank)
    .filter((c, i, all) => all.findIndex((x) => samePage(x.url, c.url)) === i);
}

/* ---------------- What is saved ---------------- */

const KEEP = 4, KEEP_REJECTED = 20;
const isRejected = (r: CitationRecord, url: string) => r.rejected.some((x) => samePage(x, url));
const fresh = (): CitationRecord => ({ listings: [], rejected: [] });

/**
 * A directory's record after a search. The owner's answers stay. A confirmed listing the search did not return keeps
 * its earlier evidence and date. "Not listed" is asked again only when a page turns up that the owner has not seen.
 */
export function afterSearch(prev: CitationRecord | undefined, found: Compared[] | null, at: string, details: string): CitationRecord {
  const rec = prev ?? fresh();
  if (!found) return { ...rec, checkedAt: at, search: "failed" };
  const toSave = (c: Compared): CitationListing => ({ url: c.url, name: c.name, address: c.address, phone: c.phone, website: c.website, at, details });
  const mine = rec.confirmed?.kind === "listing" ? rec.confirmed.url : undefined;
  const now = found.map(toSave);
  const own = mine ? now.find((l) => samePage(l.url, mine)) : undefined;
  const kept = mine ? [own ? { ...own, url: mine } : rec.listings.find((l) => l.url === mine)!] : [];
  const listings = [...kept, ...now.filter((l) => l !== own)].slice(0, KEEP);
  const unseen = now.some((l) => !isRejected(rec, l.url) && !rec.listings.some((x) => samePage(x.url, l.url)));
  const { confirmed, ...rest } = rec;
  return { ...rest, ...(confirmed && !(confirmed.kind === "not_listed" && unseen) ? { confirmed } : {}), listings, checkedAt: at, search: now.length ? "found" : "empty" };
}

export type Answer = { kind: "mine" | "not_mine"; url: string } | { kind: "paste"; url: string } | { kind: "not_listed" } | { kind: "undo" }
  | { kind: "check"; url: string; check: OwnerCheckAnswer; details?: string };

/** Which fields each owner answer says are correct. A field that is not named here was not checked. */
const CHECKED: Record<OwnerCheckAnswer, readonly ("address" | "phone")[]> = { address: ["address"], phone: ["phone"], both: ["address", "phone"], incorrect: [], cannot: [] };
export const isOwnerCheck = (s: unknown): s is OwnerCheckAnswer => typeof s === "string" && Object.hasOwn(CHECKED, s);
/** An answer given before the first audit belongs to the details that audit used, so that a later change of details ends it. */
export function datedCheck(rec: CitationRecord, details: string): CitationRecord {
  const c = rec.confirmed;
  return c?.kind === "listing" && c.check && !c.check.details ? { ...rec, confirmed: { ...c, check: { ...c.check, details } } } : rec;
}

/** A directory's record after the owner's answer, or undefined when the answer is about a page that is no longer suggested. */
export function afterAnswer(prev: CitationRecord | undefined, a: Answer, at: string): CitationRecord | undefined {
  const rec = prev ?? fresh(), { confirmed: _, ...open } = rec;
  if (a.kind === "check") {
    const c = rec.confirmed;
    return c?.kind === "listing" && samePage(c.url, a.url) ? { ...rec, confirmed: { ...c, check: { answer: a.check, at, ...(a.details ? { details: a.details } : {}) } } } : undefined;
  }
  if (a.kind === "undo") return { ...open, rejected: [] };
  if (a.kind === "not_listed") return { ...open, confirmed: { kind: "not_listed", at } };
  const known = rec.listings.find((l) => samePage(l.url, a.url));
  if (a.kind === "paste") {
    const url = known?.url ?? a.url;
    // Nothing is known about a pasted page until a search returns it.
    const own: CitationListing = known ?? { url, name: "unverified", address: "unverified", phone: "unverified", website: "unverified" };
    return { ...open, listings: [own, ...rec.listings.filter((l) => l !== known)].slice(0, KEEP), rejected: rec.rejected.filter((x) => !samePage(x, url)), confirmed: { kind: "listing", url, source: known ? "search" : "owner", at } };
  }
  if (!known) return undefined;
  if (a.kind === "mine") return { ...open, rejected: rec.rejected.filter((x) => !samePage(x, known.url)), confirmed: { kind: "listing", url: known.url, source: "search", at } };
  return { ...open, rejected: [known.url, ...rec.rejected.filter((x) => x !== known.url)].slice(0, KEEP_REJECTED) };
}

/* ---------------- What is shown ---------------- */

export type Outcome = "consistent" | "inconsistent" | "not_found" | "unverified";
export type CitationRow = {
  directory: Directory; outcome: Outcome; reason: string;
  /** What a Consistent or Inconsistent rests on: the text the search quoted, or only the owner's own check. */
  basis?: "evidence" | "owner";
  /** The owner's check of a confirmed listing. old: made for earlier business details, so it no longer counts. */
  check?: OwnerCheck & { fields: readonly ("address" | "phone")[]; old: boolean };
  confirmation: "confirmed" | "not_listed" | "waiting" | "none";
  /** The confirmed listing, or else the best suggestion. */
  listing?: CitationListing; others: CitationListing[]; checkedAt?: string; canUndo: boolean; searchFailed: boolean;
};

const FIELDS = [["address", "address"], ["phone", "phone number"], ["website", "website"]] as const;
/**
 * Only a listing the owner confirmed can be Consistent, and only when its address matched in the search or was checked by
 * the owner. The two sources stay apart: when they disagree about a field, nothing is decided.
 */
function outcomeOf(rec: CitationRecord | undefined, l: CitationListing | undefined, details: string | undefined, check: CitationRow["check"]): Pick<CitationRow, "outcome" | "reason" | "basis"> {
  const un = (reason: string) => ({ outcome: "unverified" as const, reason });
  if (rec?.confirmed?.kind === "not_listed") return { outcome: "not_found", reason: "You checked and this business is not listed here." };
  if (!l) return un(!rec?.checkedAt ? "Not checked yet." : rec.search === "failed" ? "The search did not work this time. This says nothing about your listing."
    : rec.listings.length ? "None of the suggestions was yours." : "The search showed no matching page. You may still be listed.");
  if (rec?.confirmed?.kind !== "listing") return un(l.address === "mismatch" ? "Same name, different address. It may be an old listing or another branch." : l.address === "match" && l.name === "match" ? "Name and address match. Is it yours?" : "This may be your listing. Open it to check.");
  const current = Boolean(l.at) && l.details === details, owner = check && !check.old ? check : undefined, ok = owner?.fields ?? [];
  const vouched = (f: string) => ok.some((x) => x === f);
  const differs = current ? FIELDS.filter(([f]) => l[f] === "mismatch") : [], wrong = differs.filter(([f]) => !vouched(f)).map(([, t]) => t);
  if (wrong.length) return { outcome: "inconsistent", basis: "evidence", reason: `The search showed a different ${wrong.join(" and ")}.` };
  if (owner?.answer === "incorrect") return { outcome: "inconsistent", basis: "owner", reason: "You found one or more incorrect details on this listing." };
  if (differs.length) return un(`You found the ${differs.map(([, t]) => t).join(" and ")} correct, but the search showed something different, so this is not counted.`);
  if (current && l.address === "match" && l.name === "match") {
    const unread = (["phone", "website"] as const).filter((f) => l[f] !== "match");
    return { outcome: "consistent", basis: "evidence", reason: unread.length ? `Name and address match. The search could not compare the ${unread.join(" and ")}.` : "Name, address, phone and website match." };
  }
  if (vouched("address")) return { outcome: "consistent", basis: "owner", reason: `You found the ${ok.join(" and ")} correct. The search could not confirm this listing.` };
  if (vouched("phone")) return un("You checked the phone only. Without the address, this is not counted.");
  if (!l.at) return un("You added this link. Check its details yourself below, or run a search for it.");
  if (!current) return un("This was checked against earlier business details. Check it again.");
  return un(l.address !== "match" ? "The search could not read the address, so this is not counted." : "The search could not match the business name, so this is not counted.");
}

export function citationRows(audit: CitationAudit, type: BusinessType): CitationRow[] {
  return directoriesFor(type).map((directory) => {
    const rec = audit.directories[directory], mine = rec?.confirmed?.kind === "listing" ? rec.confirmed.url : undefined;
    const open = rec?.confirmed?.kind === "not_listed" ? [] : (rec?.listings ?? []).filter((l) => !isRejected(rec!, l.url));
    const listing = mine ? open.find((l) => l.url === mine) : open[0];
    const said = listing && rec?.confirmed?.kind === "listing" ? rec.confirmed.check : undefined;
    const check = said && { ...said, fields: CHECKED[said.answer], old: Boolean(said.details && said.details !== audit.details) };
    return { directory, ...outcomeOf(rec, listing, audit.details, check), check, listing, others: open.filter((l) => l !== listing),
      confirmation: rec?.confirmed ? (rec.confirmed.kind === "listing" ? "confirmed" : "not_listed") : listing ? "waiting" : "none",
      checkedAt: mine ? listing?.at : rec?.checkedAt, canUndo: Boolean(rec?.confirmed || rec?.rejected.length), searchFailed: rec?.search === "failed" };
  });
}

export type CitationSummary = Record<Outcome, number> & { verified: number; waiting: number; score: number | null; judged: number; byOwner: number };
/** Score: consistent listings out of the confirmed listings that could be judged. Below two of those there is none. byOwner: how many of them rest only on the owner's check. */
export function citationSummary(rows: CitationRow[]): CitationSummary {
  const n = (o: Outcome) => rows.filter((r) => r.outcome === o).length;
  const consistent = n("consistent"), inconsistent = n("inconsistent"), not_found = n("not_found"), judged = consistent + inconsistent;
  return { judged, byOwner: rows.filter((r) => r.basis === "owner").length, consistent, inconsistent, not_found, unverified: n("unverified"), verified: judged + not_found, waiting: rows.filter((r) => r.confirmation === "waiting").length,
    score: judged >= 2 ? Math.round((consistent / judged) * 100) : null };
}

/** What the audit form starts with: the connected Google Business Profile, or else the saved business details. */
export function startDetails(b: Business, profile?: { title: string; address?: string; phone?: string; website?: string }) {
  return { name: profile?.title || b.name, address: profile?.address ?? "", phone: profile?.phone || b.phone || "", website: profile?.website || b.website || "" };
}

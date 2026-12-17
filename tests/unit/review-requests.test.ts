import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { CATEGORIES } from "@/lib/business";
import { clearLists, listKey, localDate, readList, writeList } from "@/lib/review-list";
import { fillMessage, indianMobile, isPreviewBot, maskPhone, messageProblem, reviewChange, reviewLink, standardMessage, whatsappUrl } from "@/lib/review-requests";

const ROOT = path.resolve(import.meta.dirname, "../..");

test("Indian mobile numbers: common ways of writing one become the same number, anything else is refused", () => {
  for (const ok of ["9876543210", "98765 43210", "098765-43210", "+91 98765 43210", "919876543210", "0091 98765 43210", "(+91) 98765.43210"]) assert.equal(indianMobile(ok), "+919876543210", ok);
  assert.equal(indianMobile("9198765432"), "+919198765432", "a mobile number that starts with 91");
  for (const bad of ["", "12345", "5876543210", "987654321", "98765432101", "+44 7700 900123", "98765abc43210", "022 2345 6789", "+1 987 654 3210"]) assert.equal(indianMobile(bad), null, bad);
  assert.equal(maskPhone("+919876543210"), "•••••• 3210");
});

test("the WhatsApp address holds the number and the whole message, with every character safe", () => {
  const text = "नमस्ते A & B? 100% #1\nhttps://x.test/r/abc";
  const u = new URL(whatsappUrl("+919876543210", text));
  assert.equal(u.origin + u.pathname, "https://wa.me/919876543210");
  assert.equal(u.searchParams.get("text"), text);
});

test("standard messages: one per kind of business and language, each neutral and allowed by our own rules", () => {
  const seen = new Set<string>();
  for (const c of CATEGORIES) for (const language of ["en", "hi", "hinglish"] as const) {
    const m = standardMessage({ category: c.label, type: c.type, language });
    seen.add(m);
    assert.ok(m.length <= 500);
    for (const p of ["{customer}", "{name}", "{link}"]) assert.equal(m.split(p).length, 2, `${c.label} ${language} ${p}`);
    assert.equal(messageProblem(m, { name: "Zentrix", type: c.type }), undefined, m);
  }
  assert.ok(seen.size >= 15, "clinic, restaurant, salon, hotel, gym and other");
  assert.match(standardMessage({ category: "Cafe", type: "general" }), /dining with us/);
  assert.match(standardMessage({ category: "Eye Hospital", type: "healthcare" }), /visiting \{name\}/);
});

test("filling in: typed braces stay as typed, and without a customer the greeting still reads well", () => {
  const t = "Hello {customer}, thanks from {name}: {link}";
  assert.equal(fillMessage(t, { business: "A {link}", link: "L", customer: "{name}" }), "Hello {name}, thanks from A {link}: L");
  assert.equal(fillMessage(t, { business: "$& Co", link: "L" }), "Hello, thanks from $& Co: L");
});

test("messages that cannot be saved: no link, incentives, asking for good reviews only, health details for clinics", () => {
  const shop = { name: "Gift Gallery", type: "general" as const }, clinic = { name: "Skin Clinic", type: "healthcare" as const };
  assert.match(messageProblem("Please review us", shop)!, /\{link\}/);
  for (const t of ["Get 10% off: {link}", "Review and win a gift {link}", "Free coffee for a review {link}", "रिव्यू पर छूट {link}"]) assert.match(messageProblem(t, shop)!, /anything in exchange/, t);
  for (const t of ["Give us 5 stars {link}", "Leave a good review {link}", "If you were happy, review us {link}"]) assert.match(messageProblem(t, shop)!, /honest review/, t);
  assert.match(messageProblem("Hope your treatment went well {link}", clinic)!, /health details/);
  assert.equal(messageProblem("Hope your treatment went well {link}", shop), undefined);
  assert.equal(messageProblem("Thanks from Gift Gallery. Feel free to share your experience: {link}", shop), undefined);
});

test("review link: Google's own for the same connected listing, otherwise from the Place ID, never another site", () => {
  const at = { locationName: "locations/1", profile: { location: "locations/1", fetchedAt: "", title: "", hours: [], placeId: "P1", reviewUri: "https://g.page/r/abc/review" } };
  assert.equal(reviewLink({ placeId: "P1" }, at), "https://g.page/r/abc/review");
  const direct = "https://search.google.com/local/writereview?placeid=P1";
  assert.equal(reviewLink({ placeId: "P1" }, null), direct);
  assert.equal(reviewLink({ placeId: "P1" }, { ...at, locationName: "locations/2" }), direct);
  assert.equal(reviewLink({ placeId: "P1" }, { ...at, profile: { ...at.profile, placeId: "P2" } }), direct);
  for (const reviewUri of ["http://g.page/r/x", "https://evil.example/google.com", "https://notgoogle.com/x", "javascript:alert(1)"]) assert.equal(reviewLink({ placeId: "P1" }, { ...at, profile: { ...at.profile, reviewUri } }), direct, reviewUri);
  assert.equal(reviewLink({}, at), null);
});

test("new Google reviews: the change over 30 days, from the earliest count while history is short, null when unknown", () => {
  const now = Date.parse("2026-12-17T10:00:00Z"), s = (at: string, count?: number) => ({ at: `${at}T09:00:00Z`, count });
  assert.deepEqual(reviewChange([s("2026-12-17", 60), s("2026-11-10", 50), s("2026-11-15", 52), s("2026-12-01", 55)], now), { change: 8, since: "2026-11-15T09:00:00Z" });
  assert.deepEqual(reviewChange([s("2026-12-17", 48), s("2026-12-10", 50)], now), { change: -2, since: "2026-12-10T09:00:00Z" });
  for (const none of [[], [s("2026-12-17", 5)], [s("2026-12-17", 5), s("2026-12-16")], [s("2026-10-02", 5), s("2026-10-01", 4)]]) assert.equal(reviewChange(none, now), null);
});

test("link previews are not customers", () => {
  for (const ua of [null, "", "WhatsApp/2.24.1 A", "facebookexternalhit/1.1", "Mozilla/5.0 (compatible; Googlebot/2.1)"]) assert.equal(isPreviewBot(ua), true, String(ua));
  for (const ua of ["Mozilla/5.0 (Linux; Android 14; CUBOT NOTE 30) Chrome/120 Mobile", "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1"]) assert.equal(isPreviewBot(ua), false, ua);
});

/* ---------------- the list in the browser ---------------- */

class FakeStorage { [k: string]: unknown;
  getItem(k: string) { return Object.hasOwn(this, k) ? (this[k] as string) : null; }
  setItem(k: string, v: string) { this[k] = v; }
  removeItem(k: string) { delete this[k]; } }
const ls = () => (globalThis as unknown as { localStorage: FakeStorage }).localStorage;
beforeEach(() => { Object.defineProperty(globalThis, "localStorage", { value: new FakeStorage(), configurable: true, writable: true }); });
const row = { at: "2026-12-17T10:00:00Z", name: "Asha", phone: "+919876543210" };

test("today's list: kept per account and location, gone on another day, on log out and for another account", () => {
  const a = listKey("u1", "main"), b = listKey("u1", "b2"), other = listKey("u2", "main");
  assert.ok(writeList(a, [row]));
  assert.deepEqual([readList(a), readList(b)], [[row], []]);
  // Yesterday's list is deleted when it is read.
  ls().setItem(b, JSON.stringify({ date: localDate(new Date(Date.now() - 86_400_000)), rows: [row] }));
  assert.deepEqual(readList(b), []);
  assert.equal(ls().getItem(b), null);
  // Opening any app page as u1 removes old lists and another account's; today's own list stays.
  ls().setItem(b, JSON.stringify({ date: "2026-01-01", rows: [row] }));
  writeList(other, [row]);
  ls().setItem("unrelated", "x");
  clearLists("u1");
  assert.deepEqual(Object.keys(ls()), [a, "unrelated"]);
  clearLists();
  assert.deepEqual(Object.keys(ls()), ["unrelated"]);
});

test("a damaged list, or storage that is switched off, never breaks the page", () => {
  const k = listKey("u1", "main");
  for (const bad of ["{", "null", "[]", '{"date":1}']) { ls().setItem(k, bad); assert.deepEqual(readList(k), []); }
  Object.defineProperty(globalThis, "localStorage", { get() { throw new Error("denied"); }, configurable: true });
  assert.deepEqual(readList(k), []);
  assert.equal(writeList(k, [row]), false);
  clearLists();
});

test("privacy: the server's part of Review Requests has nowhere to put a name, a number or a hash", () => {
  const read = (f: string) => readFileSync(path.join(ROOT, f), "utf8");
  const sql = read("supabase/migrations/20261218000000_review_requests.sql").replace(/--.*$/gm, "");
  const columns = [...sql.match(/create table[^(]*\(([\s\S]*?)\n\);/)![1].matchAll(/^ {2}(\w+) +(?:text|uuid|timestamptz)/gm)].map((m) => m[1]);
  assert.deepEqual(columns, ["code", "user_id", "location_id", "created_at", "opened_at", "clicked_at"]);
  // What the browser may call, and with what: the location and codes only.
  const ui = read("src/components/ReviewRequests.tsx");
  const calls = [...ui.matchAll(/(\w+Action)\(([^()]*(?:\([^()]*\))?[^()]*)\)/g)].map((m) => `${m[1]}(${m[2]})`);
  assert.deepEqual(calls.sort(), ['newReviewCodeAction(p.loc)', 'recordShareEventAction("whatsapp_opened")', "syncReviewCodesAction(p.loc, codes.slice(0, 500))"]);
  assert.doesNotMatch(ui, /fetch\(|sendBeacon|XMLHttpRequest|console\./);
  for (const id of ["rr-name", "rr-phone"]) assert.doesNotMatch(ui.match(new RegExp(`<input id="${id}"[^\\n]*`))![0], /\sname=/);
});

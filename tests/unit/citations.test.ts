import { test } from "node:test";
import assert from "node:assert/strict";
import { afterAnswer, afterSearch, citationRows, citationSummary, compare, datedCheck, directoriesFor, isListing, nameFromUrl, onDirectory, pastedUrl, phonesIn, pinsIn, searchableDirectories, sitesIn, suggestions, type Answer, type FoundPage, type Reference } from "@/lib/citations";
import type { CitationAudit, CitationRecord, Directory, OwnerCheckAnswer } from "@/lib/types";

const ref: Reference = { name: "Hotel West End", address: "604, Dr. Pikle Road, Karwar, Karnataka, 581301", city: "Karwar", phone: "+91 94824 03730", website: "https://www.hotelwestend.in" };
const GOOD = "604 Dr Pikle Road, Karwar 581301";
const page = (quotes: string[], title = "Hotel Westend", url = "https://www.facebook.com/a", claims: string[] = []): FoundPage => ({ url, title, quotes, claims });
const AT = "2026-12-16T10:00:00.000Z";
const audit = (directories: CitationAudit["directories"], details = "d1"): CitationAudit => ({ details, directories });
const searched = (quotes: string[], title?: string) => afterSearch(undefined, suggestions(ref, [page(quotes, title)], "facebook"), AT, "d1");
const row = (rec: CitationRecord | undefined, details = "d1") => citationRows(audit({ facebook: rec }, details), "general").find((r) => r.directory === "facebook")!;
const mine = (rec: CitationRecord) => afterAnswer(rec, { kind: "mine", url: rec.listings[0].url }, AT)!;

test("directories: Practo for healthcare only, and the search switch can turn off all or some", () => {
  assert.deepEqual(directoriesFor("general"), ["justdial", "facebook", "sulekha"]);
  assert.ok(directoriesFor("healthcare").includes("practo"));
  assert.equal(searchableDirectories(undefined).length, 4);
  assert.deepEqual([searchableDirectories("off"), searchableDirectories("flase"), searchableDirectories("facebook, Practo")], [[], [], ["facebook", "practo"]]);
});

test("links: only listing pages on the directory itself are accepted", () => {
  for (const bad of ["https://justdial.com.evil.example/x_BZDET", "https://evil.example/justdial.com/_BZDET", "https://u@justdial.com/x/_BZDET", "javascript:alert(1)"]) assert.equal(onDirectory(bad, "justdial"), false, bad);
  assert.ok(!isListing("https://www.justdial.com/Chennai/Apollo/nct-11976235", "justdial") && !isListing("https://www.facebook.com/x/posts/1", "facebook") && !isListing("https://www.facebook.com/", "facebook"));
  assert.deepEqual(pastedUrl(" http://www.facebook.com/my.clinic/?ref=x#a ", "facebook"), { url: "https://www.facebook.com/my.clinic" });
  assert.deepEqual(pastedUrl("www.facebook.com/profile.php?id=12&sk=about", "facebook"), { url: "https://www.facebook.com/profile.php?id=12" });
  for (const bad of ["", "hello", "https://google.com/x", "https://www.facebook.com/share/abc", "https://www.facebook.com/x/posts/1"]) assert.ok("error" in pastedUrl(bad, "facebook"), bad);
  assert.equal(nameFromUrl("https://www.justdial.com/Chennai/Nalli-Silk-Sarees-Near-Road-T-Nagar/044P_BZDET", "justdial"), "Nalli Silk Sarees");
});

test("values: phones, PIN codes and websites are read from text", () => {
  assert.deepEqual(phonesIn("+91 44 4040 1066, 080-233-92416, PIN 600 006 98199 16333, 1800-425-4567"), ["4440401066", "8023392416", "9819916333", "18004254567"]);
  assert.deepEqual(phonesIn("4.5 72,656 Rating, 560040, 2026-12-16"), []);
  assert.deepEqual(pinsIn("Chennai - 600 006 and 560040, 150000 followers"), ["600006", "560040"]);
  assert.deepEqual(sitesIn("www.trincas.in hello@gmail.com justdial.com netflix.com"), ["trincas.in", "netflix.com"]);
});

test("a full match is consistent only after the owner confirms it", () => {
  const rec = searched([`${GOOD} +91 94824 03730`]);
  assert.deepEqual([row(rec).outcome, row(rec).confirmation], ["unverified", "waiting"]);
  assert.deepEqual([row(mine(rec)).outcome, row(mine(rec)).confirmation], ["consistent", "confirmed"]);
});

test("a phone match alone is never consistent, and an unread address never matches", () => {
  for (const quote of ["Call +91 94824 03730", "9 Second Avenue, Ashok Colony +91 94824 03730"]) {
    const rec = searched([quote]);
    assert.equal(rec.listings[0].phone, "match");
    assert.notEqual(rec.listings[0].address, "match");
    assert.equal(row(mine(rec)).outcome, "unverified", quote);
  }
  assert.equal(compare(ref, page(["Call +91 94824 03730"])).address, "not_shown");
  assert.equal(compare(ref, page(["9 Second Avenue, Ashok Colony"])).address, "unverified", "an address is shown, so not 'not shown'");
  assert.equal(compare(ref, page(["612 Dr Pikle Road, Karwar 581301"])).address, "unverified", "another house number");
  assert.equal(compare({ ...ref, address: "" }, page([GOOD])).address, "unverified", "nothing to compare with");
});

test("what Claude writes without a quote decides nothing", () => {
  const c = compare(ref, page([], "Hotel Westend", "https://www.facebook.com/a", [`${GOOD} +91 94824 03730 hotelwestend.in`]));
  assert.deepEqual([c.address, c.phone, c.website], ["unverified", "unverified", "unverified"]);
});

test("another address for the same name and city is a possible old listing; confirmed, it is inconsistent", () => {
  const rec = searched(["12 Beach Street, Karwar 581304"]);
  assert.equal(rec.listings[0].address, "mismatch");
  assert.match(row(rec).reason, /old listing/);
  assert.equal(row(rec).outcome, "unverified");
  assert.equal(row(mine(rec)).outcome, "inconsistent");
  assert.equal(suggestions(ref, [page(["12 Beach Street, Pune 411001"])], "facebook").length, 0, "a branch in another city");
  assert.equal(suggestions(ref, [page([GOOD], "Hotel Sunrise")], "facebook").length, 0, "another business at the address");
  assert.equal(suggestions({ ...ref, name: "Venkat Skin Clinic" }, [page([], "Venkataram Mysore")], "facebook").length, 0);
  assert.equal(row(mine(searched([`${GOOD} +91 90000 00001`]))).outcome, "inconsistent");
});

test("an empty or failed search is Couldn't Verify, never Not Found; only the owner can say Not Found", () => {
  const empty = afterSearch(undefined, [], AT, "d1"), failed = afterSearch(undefined, null, AT, "d1");
  assert.deepEqual([row(empty).outcome, row(failed).outcome, row(undefined).outcome], ["unverified", "unverified", "unverified"]);
  const none = afterAnswer(empty, { kind: "not_listed" }, AT)!;
  assert.deepEqual([row(none).outcome, row(none).confirmation], ["not_found", "not_listed"]);
  assert.equal(row(afterSearch(none, [], AT, "d1")).outcome, "not_found", "kept after another empty search");
  assert.equal(row(afterSearch(none, suggestions(ref, [page([GOOD])], "facebook"), AT, "d1")).confirmation, "waiting", "asked again when a new page turns up");
  assert.equal(row(afterAnswer(none, { kind: "undo" }, AT)).outcome, "unverified");
});

test("answers: rejected pages stay away, a pasted link has no evidence until a search returns it, unknown pages are refused", () => {
  const rec = searched([GOOD]), say = (r: CitationRecord, a: Answer) => afterAnswer(r, a, AT)!;
  const no = say(rec, { kind: "not_mine", url: rec.listings[0].url });
  assert.equal(row(no).listing, undefined);
  assert.equal(row(afterSearch(no, suggestions(ref, [page([GOOD])], "facebook"), AT, "d1")).listing, undefined);
  assert.equal(afterAnswer(rec, { kind: "mine", url: "https://www.facebook.com/other" }, AT), undefined);
  const pasted = say(rec, { kind: "paste", url: "https://www.facebook.com/b" });
  assert.deepEqual([row(pasted).outcome, row(pasted).listing?.address, row(pasted).checkedAt], ["unverified", "unverified", undefined]);
  const again = afterSearch(pasted, suggestions(ref, [page([GOOD], "Hotel Westend", "https://m.facebook.com/b/")], "facebook"), AT, "d1");
  assert.deepEqual([row(again).outcome, row(again).listing?.url], ["consistent", "https://www.facebook.com/b"]);
});

test("a confirmed listing keeps its evidence when a later search misses it, unless the details changed", () => {
  const ok = mine(searched([GOOD])), later = "2026-12-20T10:00:00.000Z";
  for (const found of [[], null]) {
    const r = row(afterSearch(ok, found, later, "d1"));
    assert.deepEqual([r.outcome, r.checkedAt], ["consistent", AT]);
  }
  assert.equal(row(afterSearch(ok, [], later, "d2"), "d2").outcome, "unverified");
});

test("score: only confirmed listings with evidence, and none below two", () => {
  const good = mine(searched([GOOD])), bad = mine(searched(["12 Beach Street, Karwar 581304"])), waiting = searched([GOOD]);
  const none = afterAnswer(undefined, { kind: "not_listed" }, AT)!;
  const sum = (d: Partial<Record<Directory, CitationRecord>>) => citationSummary(citationRows(audit(d), "healthcare"));
  assert.equal(sum({ justdial: good, facebook: waiting }).score, null);
  assert.equal(sum({ justdial: good, facebook: none }).score, null, "one listing is not enough, whatever else was verified");
  assert.deepEqual({ ...sum({ justdial: good, facebook: bad, practo: none }) }, { consistent: 1, inconsistent: 1, not_found: 1, unverified: 1, verified: 3, waiting: 0, score: 50, judged: 2, byOwner: 0 });
  assert.equal(sum({ justdial: good, facebook: good }).score, 100);
});

const check = (rec: CitationRecord, answer: OwnerCheckAnswer, details: string | undefined = "d1") => afterAnswer(rec, { kind: "check", url: rec.listings[0].url, check: answer, details }, AT)!;
const result = (rec: CitationRecord, details?: string) => { const r = row(rec, details); return [r.outcome, r.basis]; };

test("owner check: counts only for the fields it names, and is kept apart from the search evidence", () => {
  const unread = mine(searched(["A lovely place"]));
  assert.deepEqual(result(unread), ["unverified", undefined]);
  assert.deepEqual(result(check(unread, "address")), ["consistent", "owner"]);
  assert.deepEqual(result(check(unread, "both")), ["consistent", "owner"]);
  assert.deepEqual(result(check(unread, "phone")), ["unverified", undefined], "a phone alone is never consistent");
  assert.deepEqual(result(check(unread, "cannot")), ["unverified", undefined]);
  assert.deepEqual(result(check(unread, "incorrect")), ["inconsistent", "owner"]);
  assert.deepEqual([row(check(unread, "address")).check?.fields, row(check(unread, "both")).check?.fields, row(check(unread, "cannot")).check?.fields], [["address"], ["address", "phone"], []]);
  assert.equal(row(check(unread, "both")).listing?.address, "not_shown", "the evidence itself does not change");
  const matched = mine(searched([GOOD]));
  for (const a of ["address", "phone", "both", "cannot"] as const) assert.deepEqual(result(check(matched, a)), ["consistent", "evidence"], a);
  assert.deepEqual(result(check(matched, "incorrect")), ["inconsistent", "owner"], "the owner saw something wrong");
});

test("owner check: a difference in an unchecked field still counts, and a disagreement decides nothing", () => {
  const wrongPhone = mine(searched([`${GOOD} +91 90000 00001`])), old = mine(searched(["12 Beach Street, Karwar 581304"]));
  assert.deepEqual(result(check(wrongPhone, "address")), ["inconsistent", "evidence"]);
  assert.deepEqual(result(check(wrongPhone, "both")), ["unverified", undefined]);
  assert.match(row(check(old, "address")).reason, /You found the address correct, but the search showed something different/);
  assert.deepEqual(result(check(old, "phone")), ["inconsistent", "evidence"]);
});

test("owner check: only for the confirmed listing, can be changed, and ends with the confirmation or a change of details", () => {
  const rec = searched(["A lovely place"]), done = check(mine(rec), "both");
  assert.equal(check(rec, "both"), undefined, "not confirmed yet");
  assert.equal(afterAnswer(done, { kind: "check", url: "https://www.facebook.com/other", check: "both" }, AT), undefined);
  assert.deepEqual(result(check(done, "incorrect")), ["inconsistent", "owner"]);
  const again = mine(afterAnswer(done, { kind: "undo" }, AT)!);
  assert.deepEqual([row(again).check, row(again).outcome], [undefined, "unverified"]);
  assert.deepEqual(result(afterSearch(done, null, AT, "d1")), ["consistent", "owner"], "kept after a failed search");
  assert.deepEqual([...result(done, "d2"), row(done, "d2").check?.old], ["unverified", undefined, true]);
  // A pasted link checked before any audit: the first audit dates the check, a later change of details ends it.
  const pasted = check(afterAnswer(undefined, { kind: "paste", url: "https://www.facebook.com/b" }, AT)!, "address", "");
  assert.deepEqual(result(pasted), ["consistent", "owner"]);
  assert.deepEqual(result(datedCheck(pasted, "d1")), ["consistent", "owner"]);
  assert.deepEqual(result(datedCheck(datedCheck(pasted, "d1"), "d2"), "d2"), ["unverified", undefined]);
});

test("score: says how many results rest on the owner's check", () => {
  const good = mine(searched([GOOD])), own = check(mine(searched(["A lovely place"])), "address"), phone = check(mine(searched(["A lovely place"])), "phone");
  const sum = (d: Partial<Record<Directory, CitationRecord>>) => { const s = citationSummary(citationRows(audit(d), "healthcare")); return [s.score, s.judged, s.byOwner]; };
  assert.deepEqual(sum({ justdial: good, facebook: own }), [100, 2, 1]);
  assert.deepEqual(sum({ justdial: own, facebook: check(own, "incorrect") }), [50, 2, 2]);
  assert.deepEqual(sum({ justdial: good, facebook: phone }), [null, 1, 0]);
});

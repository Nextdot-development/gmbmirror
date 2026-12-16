import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { authUser, startPostgres, useSupabaseMode, type TestDb } from "./harness";
import type { Directory } from "@/lib/types";

// Citation Audit in Supabase mode against a real local PostgreSQL: the migration, what is saved, isolation between
// users and locations, limits and simultaneous audits. Claude is a fake fetch.
let t: TestDb;
let db: typeof import("@/lib/store").db, run: typeof import("@/lib/citation-audit").runCitationAudit, as: typeof import("@/lib/ai-usage").runAsAiUser;
const DIR = path.join(import.meta.dirname, "../../supabase/migrations"), FILE = "20261217000000_citation_audit.sql", SQL = readFileSync(path.join(DIR, FILE), "utf8");
const realFetch = globalThis.fetch;
const ref = { name: "Asha Dental", address: "12, MG Road, Pune, 411001", city: "Pune", phone: "9822011111", website: "" };
const DIRS: Directory[] = ["justdial", "facebook"];
let calls: { tools: { allowed_domains: string[] }[]; messages: { content: string }[] }[] = [], status = 200;
const url = (d: string) => (d === "justdial.com" ? "https://www.justdial.com/Pune/Asha-Dental/1_BZDET" : "https://www.facebook.com/ashadental");
before(async () => {
  t = await startPostgres();
  useSupabaseMode(t.url);
  process.env.DATABASE_POOL_MAX = "10";
  process.env.ANTHROPIC_API_KEY = "fake";
  db = (await import("@/lib/store")).db;
  run = (await import("@/lib/citation-audit")).runCitationAudit;
  as = (await import("@/lib/ai-usage")).runAsAiUser;
  globalThis.fetch = (async (_: string, init: RequestInit) => {
    const j = JSON.parse(String(init.body));
    calls.push(j);
    await new Promise((r) => setTimeout(r, 50));
    if (status !== 200) return new Response("{}", { status });
    const u = url(j.tools[0].allowed_domains[0]);
    return Response.json({ usage: { input_tokens: 100, output_tokens: 10 }, content: [
      { type: "web_search_tool_result", content: [{ url: u, title: "Asha Dental SECRET-TITLE" }, { url: "https://evil.example/x", title: "Asha Dental" }] },
      { type: "text", text: "x", citations: [{ url: u, cited_text: "SECRET-QUOTE 12, MG Road, Pune 411001 98220 11111" }, { url: "https://www.facebook.com/invented", cited_text: "12 MG Road Pune 411001" }] }] });
  }) as typeof fetch;
});
beforeEach(() => { calls = []; status = 200; });
after(async () => {
  globalThis.fetch = realFetch;
  await (await import("@/lib/db-pg")).closePool();
  await t.stop();
});
async function owner(name: string, ids = ["main"]) {
  const userId = await authUser(t.admin, `${name}@example.test`);
  await db.updateLocations(userId, (i) => ({ ...i, ids }));
  return userId;
}
const audit = (userId: string, loc = "main", dirs = DIRS) => as(userId, () => run({ userId, loc }, ref, dirs));
const used = async (userId: string) => Number((await t.admin.query("select count from public.rate_limits where key = $1", [`citations:day:${userId}`])).rows[0]?.count ?? 0);

test("migration: applies on a database in use without changing a row, reports itself, and can run again", async () => {
  await t.admin.query("create database before_it");
  const c = new (await import("pg")).default.Client({ connectionString: t.url.replace(/\/gmb$/, "/before_it") });
  await c.connect();
  try {
    await c.query(readFileSync(path.join(import.meta.dirname, "supabase-stub.sql"), "utf8"));
    // The core schema only: it must not depend on the rank tracking migration.
    await c.query(readFileSync(path.join(DIR, readdirSync(DIR).filter((f) => f.endsWith(".sql")).sort()[0]), "utf8"));
    const u = crypto.randomUUID();
    await c.query("insert into auth.users (id, email) values ($1, 'x@example.test')", [u]);
    await c.query("insert into public.accounts (user_id) values ($1)", [u]);
    await c.query("insert into public.locations (user_id, id) values ($1, 'main')", [u]);
    await c.query("insert into public.location_records (user_id, location_id, key, value) values ($1, 'main', 'business', '{}')", [u]);
    const rows = async () => JSON.stringify((await c.query("select * from public.location_records")).rows);
    const check = async () => Object.values((await c.query(SQL.match(/^-- check: (.+)$/m)![1])).rows[0])[0];
    const was = await rows(), add = (k: string) => c.query("insert into public.location_records (user_id, location_id, key, value) values ($1, 'main', $2, '{}')", [u, k]);
    assert.equal(await check(), false);
    await assert.rejects(add("citations"));
    for (let i = 0; i < 2; i++) { await c.query(`begin; ${SQL}; commit`); assert.equal(await check(), true); }
    assert.equal(await rows(), was);
    await add("citations");
    await assert.rejects(add("anything_else"));
  } finally { await c.end(); }
});

test("an audit saves links, results and times only, and ignores links the search did not return", async () => {
  const u = await owner("save");
  const r = await audit(u);
  assert.ok(!("error" in r) && r.failed.length === 0);
  const saved = await db.getCitations({ userId: u, loc: "main" });
  assert.deepEqual(saved.directories.facebook!.listings.map((l) => [l.url, l.name, l.address, l.phone, l.website]), [["https://www.facebook.com/ashadental", "match", "match", "match", "not_shown"]]);
  assert.equal(saved.running, undefined);
  assert.doesNotMatch(JSON.stringify(saved), /SECRET|MG Road|98220|9822011111|411001|invented|evil/);
  assert.doesNotMatch(calls[0].messages[0].content, /98220/, "the phone is not sent");
  const usage = await db.getUserKey<Record<string, { calls: number }>>(u, "ai_usage", {});
  assert.equal(Object.values(usage)[0].calls, 2, "side-by-side calls are all counted");
});

test("isolation: users and locations never share an audit; browsers read only their own and write nothing; it goes with the location", async () => {
  const a = await owner("iso-a", ["main", "b2"]), b = await owner("iso-b");
  await audit(a); await audit(b);
  assert.deepEqual((await db.getCitations({ userId: a, loc: "b2" })).directories, {});
  const c = await t.admin.connect();
  try {
    await c.query("begin");
    await c.query("set local role authenticated");
    await c.query("select set_config('request.jwt.claims', $1, true), set_config('request.jwt.claim.sub', $2, true)", [JSON.stringify({ sub: a }), a]);
    const seen = (await c.query("select user_id from public.location_records where key = 'citations'")).rows;
    assert.deepEqual(seen.map((r) => r.user_id), [a]);
    await assert.rejects(async () => { const r = await c.query("update public.location_records set value = '{}' where key = 'citations'"); if (!r.rowCount) throw new Error("no row"); });
  } finally { await c.query("rollback"); c.release(); }
  await audit(a, "b2");
  await db.removeLocation(a, "b2");
  assert.equal((await t.admin.query("select 1 from public.location_records where user_id = $1 and location_id = 'b2'", [a])).rowCount, 0);
  assert.ok((await db.getCitations({ userId: a, loc: "main" })).directories.justdial);
});

test("limits: two audits at once run once, the daily limit spends nothing more, refused searches are given back", async () => {
  const u = await owner("limits");
  const two = await Promise.all([audit(u), audit(u)]);
  assert.equal(two.filter((r) => "error" in r && /already running/.test(r.error)).length, 1);
  assert.equal(calls.length, 2);
  for (const bad of [400, 403, 429, 529]) {
    calls = []; status = bad;
    const r = await audit(u);
    assert.ok(!("error" in r) && r.failed.length === 2);
    assert.equal(calls.length, 2, `no automatic retry after ${bad}`);
  }
  assert.equal(await used(u), 2);
  assert.ok((await db.getCitations({ userId: u, loc: "main" })).directories.facebook!.listings.length, "a failed search keeps what was found");
  status = 200;
  for (let i = 0; i < 5; i++) assert.ok(!("error" in (await audit(u))));
  calls = [];
  const full = await audit(u);
  assert.match("error" in full ? full.error : "", /12 directories a day/);
  assert.equal(calls.length, 0);
  assert.equal((await db.getCitations({ userId: u, loc: "main" })).running, undefined);
});

test("nothing is searched when the result could not be saved, or when the search is switched off", async () => {
  const u = await owner("nosave");
  await t.admin.query("alter table public.location_records drop constraint location_records_key_check");
  await t.admin.query("alter table public.location_records add constraint location_records_key_check check (key <> 'citations') not valid");
  try {
    const r = await audit(u);
    assert.match("error" in r ? r.error : "", /no search was made/);
  } finally { await t.admin.query(SQL); }
  process.env.CITATION_SEARCH = "facebook";
  try {
    assert.ok("error" in (await audit(u, "main", ["justdial"])));
    await audit(u);
    assert.deepEqual(calls.map((c) => c.tools[0].allowed_domains[0]), ["facebook.com"]);
  } finally { delete process.env.CITATION_SEARCH; }
});

test("owner check: saved for that user and location only, without a search, and dated by the next audit", async () => {
  const { afterAnswer } = await import("@/lib/citations");
  const a = await owner("check-a", ["main", "b2"]), b = await owner("check-b"), link = "https://www.facebook.com/ashadental";
  const say = (userId: string, loc: string, answer: Parameters<typeof afterAnswer>[1]) => db.updateCitations({ userId, loc }, (cur) => {
    const next = afterAnswer(cur.directories.facebook, answer, new Date().toISOString());
    return next && { ...cur, directories: { ...cur.directories, facebook: next } };
  });
  const checkOf = async (userId: string, loc: string) => {
    const c = (await db.getCitations({ userId, loc })).directories.facebook?.confirmed;
    return c?.kind === "listing" ? c.check : undefined;
  };
  for (const [u, l] of [[a, "main"], [a, "b2"], [b, "main"]]) await say(u, l, { kind: "paste", url: link });
  await say(a, "main", { kind: "check", url: link, check: "both" });
  assert.equal((await checkOf(a, "main"))?.answer, "both");
  assert.deepEqual([await checkOf(a, "b2"), await checkOf(b, "main")], [undefined, undefined]);
  assert.deepEqual([calls.length, await used(a)], [0, 0]);
  await audit(a, "main", ["justdial"]);
  const saved = await db.getCitations({ userId: a, loc: "main" });
  assert.equal((await checkOf(a, "main"))?.details, saved.details);
  assert.equal(saved.directories.justdial!.confirmed, undefined, "another directory is not touched");
});

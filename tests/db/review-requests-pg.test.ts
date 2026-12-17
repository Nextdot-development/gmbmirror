import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { authUser, startPostgres, useSupabaseMode, type TestDb } from "./harness";

// Review Requests in Supabase mode against a real local PostgreSQL: the migration, the codes, clicks, isolation between
// users and locations, the 90 day limit, and running before the migration is applied.
let t: TestDb;
let db: typeof import("@/lib/store").db, links: typeof import("@/lib/review-links"), route: typeof import("@/app/r/[code]/route");
const DIR = path.join(import.meta.dirname, "../../supabase/migrations"), FILE = "20261217094300_review_requests.sql", SQL = readFileSync(path.join(DIR, FILE), "utf8");
before(async () => {
  t = await startPostgres();
  useSupabaseMode(t.url);
  db = (await import("@/lib/store")).db;
  links = await import("@/lib/review-links");
  route = await import("@/app/r/[code]/route");
});
after(async () => {
  await (await import("@/lib/db-pg")).closePool();
  await t.stop();
});
const biz = (placeId?: string) => ({ name: "Clinic", website: "", location: "Pune", category: "Dental Clinic", type: "healthcare" as const, audit: {}, createdAt: "2026-01-01T00:00:00Z", placeId });
async function owner(name: string, ids = ["main"]) {
  const userId = await authUser(t.admin, `${name}@example.test`);
  await db.updateLocations(userId, (i) => ({ ...i, ids }));
  for (const loc of ids) await db.saveBusiness({ userId, loc }, biz(`ChIJ${name}${loc}`));
  return userId;
}
const row = async (code: string) => (await t.admin.query("select * from public.review_requests where code = $1", [code])).rows[0];
const visit = (code: string, ua = "Mozilla/5.0 (Linux; Android 14) Chrome/120 Mobile", method: "GET" | "HEAD" = "GET") =>
  route[method](new Request(`https://x.test/r/${code}`, { headers: { "user-agent": ua } }), { params: Promise.resolve({ code }) });
const age = (code: string, days: number) => t.admin.query("update public.review_requests set created_at = now() - make_interval(days => $2) where code = $1", [code, days]);

test("migration: applies on a database in use without changing a row, reports itself, and can run again", async () => {
  await t.admin.query("create database before_it");
  const c = new (await import("pg")).default.Client({ connectionString: t.url.replace(/\/gmb$/, "/before_it") });
  await c.connect();
  try {
    await c.query(readFileSync(path.join(import.meta.dirname, "supabase-stub.sql"), "utf8"));
    await c.query(readFileSync(path.join(DIR, readdirSync(DIR).filter((f) => f.endsWith(".sql")).sort()[0]), "utf8"));
    const u = crypto.randomUUID();
    await c.query("insert into auth.users (id, email) values ($1, 'x@example.test')", [u]);
    await c.query("insert into public.accounts (user_id) values ($1)", [u]);
    await c.query("insert into public.locations (user_id, id) values ($1, 'main')", [u]);
    await c.query(`insert into public.location_records (user_id, location_id, key, value) values ($1, 'main', 'business', '{"name":"A"}')`, [u]);
    const snapshot = async () => JSON.stringify((await c.query("select * from public.location_records")).rows);
    const check = async () => Object.values((await c.query(SQL.match(/^-- check: (.+)$/m)![1])).rows[0])[0];
    const was = await snapshot();
    assert.equal(await check(), false);
    for (let i = 0; i < 2; i++) { await c.query(`begin; ${SQL}; commit`); assert.equal(await check(), true); }
    assert.equal(await snapshot(), was);
    assert.doesNotMatch(SQL.replace(/--.*$/gm, ""), /\bdrop\b|truncate|^\s*(delete|update|insert)\b/im);
  } finally { await c.end(); }
});

test("a code: made, opened once, clicked once; counts follow; only times are saved", async () => {
  const s = { userId: await owner("flow"), loc: "main" };
  const code = (await links.createLink(s))!, unused = (await links.createLink(s))!;
  assert.match(code, /^[A-Za-z0-9]{12}$/);
  assert.notEqual(code, unused);
  assert.deepEqual(await links.linkCounts(s), { requests: 0, clicks: 0 }, "a prepared code is not a request");
  assert.deepEqual(await links.markOpened(s, [code]), { opened: 1, clicked: [] });
  assert.deepEqual(await links.markOpened(s, [code]), { opened: 0, clicked: [] }, "opened counts once");
  const r = await visit(code);
  assert.equal(r.status, 302);
  assert.equal(r.headers.get("location"), "https://search.google.com/local/writereview?placeid=ChIJflowmain");
  assert.deepEqual([r.headers.get("cache-control"), r.headers.get("set-cookie")], ["no-store", null]);
  const first = (await row(code)).clicked_at;
  assert.ok(first);
  await visit(code);
  assert.deepEqual((await row(code)).clicked_at, first, "the first click stays");
  assert.deepEqual(await links.markOpened(s, [code, unused]), { opened: 1, clicked: [code] });
  assert.deepEqual(await links.linkCounts(s), { requests: 2, clicks: 1 });
  assert.deepEqual(Object.keys(await row(code)).sort(), ["clicked_at", "code", "created_at", "location_id", "opened_at", "user_id"]);
});

test("link previews, HEAD checks, unknown and malformed codes are not clicks", async () => {
  const s = { userId: await owner("bots"), loc: "main" }, code = (await links.createLink(s))!;
  assert.equal((await visit(code, "WhatsApp/2.24.1 A")).status, 302);
  assert.equal((await visit(code, undefined, "HEAD")).status, 302);
  assert.equal((await row(code)).clicked_at, null);
  for (const bad of ["aaaaaaaaaaaa", "x", "a'; drop table", "919876543210x"]) {
    const r = await visit(bad);
    assert.equal(r.status, 404);
    assert.match(await r.text(), /no longer works/);
  }
  await db.saveBusiness(s, biz());
  assert.equal((await visit(code)).status, 404, "the business has no listing any more");
});

test("isolation: another user or location can neither mark, read nor count a code", async () => {
  const a = await owner("iso-a", ["main", "b2"]), b = await owner("iso-b");
  const code = (await links.createLink({ userId: a, loc: "main" }))!;
  await visit(code);
  for (const s of [{ userId: b, loc: "main" }, { userId: a, loc: "b2" }]) {
    assert.deepEqual(await links.markOpened(s, [code]), { opened: 0, clicked: [] });
    assert.deepEqual(await links.linkCounts(s), { requests: 0, clicks: 0 });
  }
  assert.equal((await row(code)).opened_at, null);
  // Browser roles have no access at all, not even to their own rows.
  const c = await t.admin.connect();
  try {
    for (const role of ["anon", "authenticated"]) for (const q of ["select * from public.review_requests", "update public.review_requests set clicked_at = now()", "delete from public.review_requests"]) {
      await c.query("begin");
      await c.query(`set local role ${role}`);
      await assert.rejects(c.query(q), /permission denied/);
      await c.query("rollback");
    }
  } finally { c.release(); }
});

test("90 days: an older link stops working and is deleted; deleting a location or account deletes its links", async () => {
  const userId = await owner("age", ["main", "b2"]), s = { userId, loc: "main" };
  const old = (await links.createLink(s))!, kept = (await links.createLink(s))!, second = (await links.createLink({ userId, loc: "b2" }))!;
  await age(old, 91); await age(kept, 89);
  assert.equal((await visit(old)).status, 404);
  assert.equal((await visit(kept)).status, 302);
  assert.deepEqual(await links.linkCounts(s), { requests: 0, clicks: 0 }, "older than the 30 days counted");
  assert.equal(await links.pruneLinks([userId]), 1);
  assert.deepEqual([Boolean(await row(old)), Boolean(await row(kept))], [false, true]);
  await db.removeLocation(userId, "b2");
  assert.equal(await row(second), undefined);
  await db.deleteAccountData(userId);
  assert.equal(await row(kept), undefined);
});

test("the scheduled job route deletes links older than 90 days, once a day, and nothing newer", async () => {
  // What Vercel Cron does (vercel.json): GET /api/jobs/run with the secret.
  const cron = JSON.parse(readFileSync(path.join(import.meta.dirname, "../../vercel.json"), "utf8")).crons;
  assert.deepEqual(cron, [{ path: "/api/jobs/run", schedule: "* * * * *" }]);
  process.env.CRON_SECRET = "db-test-cron-secret-0123456789";
  const { GET } = await import("@/app/api/jobs/run/route"), { NextRequest } = await import("next/server");
  const call = (secret: string) => GET(new NextRequest("https://x.test/api/jobs/run", { headers: { authorization: `Bearer ${secret}` } }));
  const s = { userId: await owner("daily"), loc: "main" };
  const old = (await links.createLink(s))!, kept = (await links.createLink(s))!, later = (await links.createLink(s))!;
  await age(old, 91); await age(kept, 89);
  const left = async () => Promise.all([old, kept, later].map(async (c) => Boolean(await row(c))));

  assert.equal((await call("wrong")).status, 401);
  assert.deepEqual(await left(), [true, true, true], "a refused call deletes nothing");
  assert.equal((await call(process.env.CRON_SECRET)).status, 200);
  assert.deepEqual(await left(), [false, true, true]);

  // The next minute's call does not repeat it; a day later it runs again.
  await age(later, 91);
  assert.equal((await call(process.env.CRON_SECRET)).status, 200);
  assert.deepEqual(await left(), [false, true, true]);
  await t.admin.query("update public.rate_limits set reset_at = now() - interval '1 second' where key = 'daily:review-links'");
  assert.equal((await call(process.env.CRON_SECRET)).status, 200);
  assert.deepEqual(await left(), [false, true, false]);
});

test("before the migration is applied: no code, no counts, no error, and other pages keep working", async () => {
  const s = { userId: await owner("early"), loc: "main" };
  await t.admin.query("alter table public.review_requests rename to review_requests_away");
  try {
    assert.equal(await links.createLink(s), null);
    assert.equal(await links.linkCounts(s), null);
    assert.deepEqual(await links.markOpened(s, ["aaaaaaaaaaaa"]), { opened: 0, clicked: [] });
    assert.equal(await links.pruneLinks([s.userId]), 0);
    assert.equal((await visit("aaaaaaaaaaaa")).status, 404);
  } finally { await t.admin.query("alter table public.review_requests_away rename to review_requests"); }
});

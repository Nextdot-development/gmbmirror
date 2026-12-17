import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { authUser, inNewProcess, startPostgres, useSupabaseMode, type TestDb } from "./harness";

// Rank tracking foundations in Supabase mode: the migration, scan runs, Row Level Security, the recurring-job fix and
// the shared per-minute guard, against a real local PostgreSQL. Google is a fake fetch.
let t: TestDb;
let db: typeof import("@/lib/store").db, runs: typeof import("@/lib/rank-store"), jobs: typeof import("@/lib/jobs");
const DIR = path.join(import.meta.dirname, "../../supabase/migrations"), FILE = "20261216000000_rank_tracking_foundations.sql";
const SQL = readFileSync(path.join(DIR, FILE), "utf8");
const ME = "ChIJmine000001", realFetch = globalThis.fetch;
before(async () => {
  t = await startPostgres();
  useSupabaseMode(t.url);
  process.env.DATABASE_POOL_MAX = "10";
  process.env.GOOGLE_PLACES_API_KEY = "AIzaFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE123";
  db = (await import("@/lib/store")).db;
  runs = await import("@/lib/rank-store");
  jobs = await import("@/lib/jobs");
});
after(async () => {
  globalThis.fetch = realFetch;
  await (await import("@/lib/db-pg")).closePool();
  await t.stop();
});
const biz = (extra: object = {}) => ({ name: "Clinic", website: "", location: "Pune", category: "Dentist", type: "healthcare" as const, audit: {}, createdAt: "2026-01-01T00:00:00Z", placeId: ME, keywords: ["skin clinic"], ...extra });
async function owner(name: string, locs = ["main"]) {
  const userId = await authUser(t.admin, `${name}@example.test`);
  await db.saveBusiness({ userId, loc: "main" }, biz());
  if (locs.length > 1) await db.updateLocations(userId, (i) => ({ ...i, ids: locs }));
  return userId;
}
const start = (userId: string, loc: string, id: string = crypto.randomUUID(), phrase = "skin clinic") => runs.claimScanRun({ userId, loc }, { id, phrase, placeId: ME, trigger: "manual" });

test("migration: applies on a database already in use without changing a row, reports itself, and can run again", async () => {
  // A database as it is today: every earlier migration, with data.
  await t.admin.query("create database before_it");
  const pg = (await import("pg")).default;
  const c = new pg.Client({ connectionString: t.url.replace(/\/gmb$/, "/before_it") });
  await c.connect();
  try {
    await c.query(readFileSync(path.join(import.meta.dirname, "supabase-stub.sql"), "utf8"));
    for (const f of readdirSync(DIR).filter((f) => f.endsWith(".sql") && f < FILE).sort()) await c.query(readFileSync(path.join(DIR, f), "utf8"));
    const u = crypto.randomUUID();
    await c.query("insert into auth.users (id, email) values ($1, 'x@example.test')", [u]);
    await c.query("insert into public.accounts (user_id) values ($1)", [u]);
    await c.query("insert into public.locations (user_id, id) values ($1, 'main')", [u]);
    await c.query(`insert into public.location_records (user_id, location_id, key, value) values ($1, 'main', 'business', '{"keywords":["skin clinic"]}'), ($1, 'main', 'places', '{"scans":[{"id":"s1"}]}')`, [u]);
    await c.query("insert into public.jobs (user_id, location_id, kind, key, status, run_at) values ($1, 'main', 'monthly_report', 'k', 'failed', now())", [u]);
    const snapshot = async () => JSON.stringify([(await c.query("select * from public.location_records order by key")).rows, (await c.query("select * from public.jobs")).rows]);
    const check = async () => Object.values((await c.query(SQL.match(/^-- check: (.+)$/m)![1])).rows[0])[0];
    const was = await snapshot();
    assert.equal(await check(), false);
    for (let i = 0; i < 2; i++) {
      await c.query(`begin; ${SQL}; commit`);
      assert.equal(await check(), true);
    }
    assert.equal(await snapshot(), was);
    assert.doesNotMatch(SQL.replace(/--.*$/gm, "").replace(/\$\$[\s\S]*?\$\$/g, ""), /drop (table|column)|truncate|^\s*(delete|update|insert)\b/im);
  } finally {
    await c.end();
  }
});

test("the setup script's security checks cover the new tables and pass", async () => {
  const sql = readFileSync(path.join(DIR, "../verify/verify_schema.sql"), "utf8").split("\n").filter((l) => !l.startsWith("\\")).join("\n");
  const rows = ([] as { rows: Record<string, unknown>[] }[]).concat((await t.admin.query(sql)) as never).flatMap((r) => r.rows ?? []);
  assert.deepEqual(rows.filter((r) => "ok" in r && r.ok !== true), []);
  assert.deepEqual(rows.filter((r) => "rls_on" in r).map((r) => [r.exists, r.rls_on]), Array(11).fill([true, true]));
});

test("constraints: phrases are unique per location, a run refers only to its own location's keyword, and states are consistent", async () => {
  const a = await owner("con-a", ["main", "b2"]), b = await owner("con-b");
  const k = await runs.addTrackedKeyword({ userId: a, loc: "main" }, " Skin  Clinic ");
  assert.equal((await runs.addTrackedKeyword({ userId: a, loc: "main" }, "skin clinic")).id, k.id);
  assert.notEqual((await runs.addTrackedKeyword({ userId: a, loc: "b2" }, "skin clinic")).id, k.id);
  await assert.rejects(t.admin.query("insert into public.tracked_keywords (user_id, location_id, phrase) values ($1, 'main', 'SKIN CLINIC')", [a]), /tracked_keywords_one_per_phrase/);
  await assert.rejects(t.admin.query("insert into public.tracked_keywords (user_id, location_id, phrase) values ($1, 'nowhere', 'x')", [a]), /foreign key/);
  const raw = (user: string, loc: string, extra = "'failed', 'timeout', now()") => t.admin.query(`insert into public.visibility_scans (user_id, location_id, keyword_id, phrase, place_id, trigger, status, failure_reason, finished_at) values ($1, $2, $3, 'x', 'p', 'manual', ${extra})`, [user, loc, k.id]);
  await assert.rejects(raw(a, "b2"), /foreign key/, "another location's keyword");
  await assert.rejects(raw(b, "main"), /foreign key/, "another user's keyword");
  await assert.rejects(raw(a, "main", "'failed', null, now()"), /visibility_scans_reason/);
  await assert.rejects(raw(a, "main", "'running', null, null"), /visibility_scans_running_lease/);
  await raw(a, "main");
  await t.admin.query("delete from public.tracked_keywords where id = $1", [k.id]);
  assert.deepEqual((await t.admin.query("select keyword_id, user_id from public.visibility_scans where user_id = $1", [a])).rows, [{ keyword_id: null, user_id: a }], "deleting a keyword keeps its runs");
});

test("one active scan per location and keyword, also across server processes; other locations, users and phrases are free", async () => {
  const a = await owner("act-a", ["main", "b2"]), b = await owner("act-b");
  const claims = await Promise.all(Array.from({ length: 15 }, () => start(a, "main")));
  assert.equal(claims.filter(Boolean).length, 1);
  const code = `const { claimScanRun } = await import("@/lib/rank-store");
    const all = await Promise.all([1, 2, 3, 4].map(() => claimScanRun({ userId: ${JSON.stringify(b)}, loc: "main" }, { id: crypto.randomUUID(), phrase: "Skin Clinic", placeId: "p", trigger: "weekly" })));
    console.log(all.filter(Boolean).length);
    await (await import("@/lib/db-pg")).closePool();`;
  const env = { DATABASE_URL: t.url, APP_MODE: "supabase" };
  const won = await Promise.all([inNewProcess(code, env), inNewProcess(code, env)]);
  assert.equal(Number(won[0]) + Number(won[1]), 1);
  assert.ok(await start(a, "b2"));
  assert.ok(await start(a, "main", undefined, "dentist"));
  assert.ok(await runs.finishScanRun({ userId: a, loc: "main" }, claims.find(Boolean)!, { status: "succeeded", measured: 25 }));
  assert.ok(await start(a, "main"));
});

test("a crashed run ends with its lease; its late result, and anyone else's, changes nothing", async () => {
  const a = await owner("lease-a", ["main", "b2"]), b = await owner("lease-b"), s = { userId: a, loc: "main" };
  const first = (await start(a, "main"))!;
  assert.equal(await start(a, "main"), null);
  await t.admin.query("update public.visibility_scans set lease_until = now() - interval '1 second' where id = $1", [first.id]);
  const second = (await start(a, "main"))!, end = { status: "succeeded", measured: 25 } as const;
  assert.equal(await runs.finishScanRun(s, first, end), false);
  assert.equal(await runs.finishScanRun({ userId: b, loc: "main" }, second, end), false, "another user");
  assert.equal(await runs.finishScanRun({ userId: a, loc: "b2" }, second, end), false, "another location");
  assert.equal(await runs.finishScanRun(s, second, end), true);
  assert.deepEqual((await runs.listScanRuns(s)).map((r) => [r.status, r.failureReason]), [["succeeded", undefined], ["failed", "interrupted"]]);
  assert.deepEqual([await runs.listScanRuns({ userId: b, loc: "main" }), await runs.listScanRuns({ userId: a, loc: "b2" })], [[], []]);
});

test("Row Level Security: the browser key reads only the user's own keywords and runs, and writes nothing", async () => {
  const a = await owner("rls-a"), b = await owner("rls-b");
  for (const u of [a, b]) { await runs.addTrackedKeyword({ userId: u, loc: "main" }, `phrase of ${u}`); await start(u, "main"); }
  const as = async (role: string, sub: string, sql: string) => {
    const c = await t.admin.connect();
    try {
      await c.query("begin");
      await c.query(`set local role ${role}`);
      await c.query("select set_config('request.jwt.claim.sub', $1, true)", [sub]);
      return (await c.query(sql)).rows;
    } finally {
      await c.query("rollback");
      c.release();
    }
  };
  for (const table of ["tracked_keywords", "visibility_scans"]) {
    assert.deepEqual((await as("authenticated", a, `select user_id from public.${table}`)).map((r) => r.user_id), [a], table);
    await assert.rejects(as("anon", "", `select * from public.${table}`), /permission denied/);
    for (const sql of [`update public.${table} set phrase = 'x'`, `delete from public.${table}`, `truncate public.${table} cascade`])
      await assert.rejects(as("authenticated", a, sql), /permission denied/, sql);
  }
  await assert.rejects(as("authenticated", a, `insert into public.tracked_keywords (user_id, location_id, phrase) values ('${b}', 'main', 'x')`), /permission denied/);
  await assert.rejects(as("authenticated", a, "select * from public.claim_next_job(now(), 60)"), /permission denied/);
});

test("removing a location or the account removes its keywords and runs, and only those", async () => {
  const a = await owner("del-a", ["main", "b2"]), b = await owner("del-b");
  for (const [u, loc] of [[a, "main"], [a, "b2"], [b, "main"]]) { await runs.addTrackedKeyword({ userId: u, loc }, "x1"); await start(u, loc); }
  const left = async (u: string) => (await t.admin.query("select (select array_agg(location_id order by location_id) from public.tracked_keywords where user_id = $1) k, (select array_agg(location_id order by location_id) from public.visibility_scans where user_id = $1) r", [u])).rows[0];
  await db.removeLocation(a, "b2");
  assert.deepEqual(await left(a), { k: ["main"], r: ["main"] });
  await db.deleteAccountData(a);
  assert.deepEqual([await left(a), await left(b)], [{ k: null, r: null }, { k: ["main"], r: ["main"] }]);
});

test("the shared scan function without a page or session: saved for its own location only; before the migration scans still work", async () => {
  globalThis.fetch = (async (u: string | URL) => Response.json(String(u).endsWith(":searchText") ? { places: [{ id: ME }] } : { id: ME, location: { latitude: 18.52, longitude: 73.85 } })) as typeof fetch;
  const { runVisibilityScan } = await import("@/lib/visibility-scan");
  const a = await owner("run-a", ["main", "b2"]), b = await owner("run-b"), s = { userId: a, loc: "main" };
  const r = await runVisibilityScan(s, { keyword: "skin clinic", trigger: "weekly" });
  assert.ok(r.ok);
  assert.deepEqual([(await runs.listScanRuns(s))[0].id, (await db.getPlaces(s)).scans[0].id], [r.scanId, r.scanId]);
  for (const other of [{ userId: a, loc: "b2" }, { userId: b, loc: "main" }]) assert.deepEqual([(await runs.listScanRuns(other)).length, (await db.getPlaces(other)).scans.length], [0, 0]);
  const stolen = await runVisibilityScan({ userId: b, loc: "b2" }, { keyword: "skin clinic", trigger: "weekly" });
  assert.ok(!stolen.ok && stolen.reason === "invalid");
  await t.admin.query("alter table public.visibility_scans rename to hidden_scans");
  const warn = console.warn;
  console.warn = () => undefined;
  try {
    assert.ok((await runVisibilityScan(s, { keyword: "dentist", trigger: "manual" })).ok);
  } finally {
    console.warn = warn;
    await t.admin.query("alter table public.hidden_scans rename to visibility_scans");
  }
});

test("per-minute guard: processes sharing the database never pass the limit together", async () => {
  await t.admin.query("delete from public.rate_limits");
  const code = `let sent = 0;
    globalThis.fetch = async () => { sent++; return Response.json({ displayName: { text: "N" } }); };
    console.error = () => {};
    const { placeName } = await import("@/lib/places");
    await Promise.allSettled(Array.from({ length: 40 }, (_, i) => placeName("ChIJplace00" + i)));
    console.log(sent);
    await (await import("@/lib/db-pg")).closePool();`;
  const env = { DATABASE_URL: t.url, APP_MODE: "supabase", PLACES_QPM_GUARD: "50" };
  const sent = (await Promise.all([1, 2, 3].map(() => inNewProcess(code, env)))).map(Number);
  assert.equal(sent.reduce((x, y) => x + y, 0), 50, `120 asked for: ${sent.join(" + ")}`);
  // A 429 seen by one process pauses the others.
  const one = `globalThis.fetch = async () => Response.json({ error: { code: 429, status: "RESOURCE_EXHAUSTED" } }, { status: 429 });
    const { placeName } = await import("@/lib/places");
    await placeName("ChIJplace00x").catch((e) => console.log(e.name));
    await (await import("@/lib/db-pg")).closePool();`;
  await t.admin.query("delete from public.rate_limits");
  assert.deepEqual([await inNewProcess(one, env), await inNewProcess(one, env)], ["PlacesError", "PlacesBusy"]);
});

test("a recurring job that failed for good stays failed, with several planners and runners at once", async () => {
  const { planRecurring } = await import("@/lib/job-handlers");
  const u = await owner("recur");
  let failures = 0;
  for (let m = 0; m < 12; m++) {
    const at = new Date(Date.parse("2026-12-05T10:00:00Z") + m * 60_000);
    await Promise.all([1, 2, 3].map(async () => {
      await planRecurring(u, at);
      await jobs.runDueJobs({ monthly_report: async () => ({ status: "failed", message: "cannot" }) }, { at, onFailed: async (id) => { if (id === u) failures++; } });
    }));
  }
  assert.equal(failures, 1);
  assert.equal((await jobs.listJobs(u)).filter((j) => j.key.endsWith("2026-11")).length, 1);
});

test("planning at the very moment a job fails never queues it a second time", async () => {
  const { pgClaimNext, pgFinish } = await import("@/lib/jobs-pg");
  const u = await owner("race"), at = new Date("2026-12-05T10:00:00Z");
  await t.admin.query("delete from public.jobs");
  for (let i = 0; i < 40; i++) {
    const job = { kind: "monthly_report" as const, loc: "main", key: `race:${i}`, runAt: at, once: true };
    await jobs.enqueue(u, job);
    const c = (await pgClaimNext(at, 300))!;
    await Promise.all([pgFinish(c, jobs.applyOutcome(c.job, { status: "failed", message: "no" }, at)), ...Array.from({ length: 4 }, () => jobs.enqueue(u, job))]);
  }
  assert.deepEqual((await t.admin.query("select status, count(*)::int n from public.jobs where user_id = $1 group by 1", [u])).rows, [{ status: "failed", n: 40 }]);
});

test("new job kinds are accepted and run after time-sensitive work; unknown kinds are still refused", async () => {
  const { pgClaimNext } = await import("@/lib/jobs-pg");
  const u = await owner("kinds"), at = new Date("2026-12-05T10:00:00Z");
  await t.admin.query("delete from public.jobs");
  const add = (kind: string) => t.admin.query("insert into public.jobs (user_id, location_id, kind, key, status, run_at) values ($1, 'main', $2, $2, 'queued', $3)", [u, kind, at]);
  for (const k of ["weekly_visibility_report", "visibility_scan", "monthly_report", "publish_post"]) await add(k);
  await assert.rejects(add("anything"), /jobs_kind_check/);
  const order: string[] = [];
  for (let c = await pgClaimNext(at, 300); c; c = await pgClaimNext(at, 300)) order.push(c.job.kind);
  assert.deepEqual(order, ["publish_post", "monthly_report", "visibility_scan", "weekly_visibility_report"]);
});

const day = (n: number) => new Date(Date.now() - n * 86_400_000);

test("daily allowance: simultaneous scans of different phrases, locations and server processes never pass it", async () => {
  await t.admin.query("delete from public.rate_limits");
  const u = await owner("daily", ["main", "b2"]), free = await owner("daily-other");
  await db.saveBusiness({ userId: u, loc: "b2" }, biz());
  // 50 points already used by saved scans, 25 more by one that is too old to count: 75 of 125 are left, so 3 scans fit.
  const saved = (id: string, at: Date) => ({ id, keyword: "x", ranks: Array(25).fill(null), at: at.toISOString() });
  await db.updatePlaces({ userId: u, loc: "main" }, (h) => ({ ...h, scans: [saved("s1", day(0.1)), saved("s3", day(1.1))] }));
  await db.updatePlaces({ userId: u, loc: "b2" }, (h) => ({ ...h, scans: [saved("s2", day(0.2))] }));
  const code = `let sent = 0;
    globalThis.fetch = async (u) => { if (!String(u).endsWith(":searchText")) return Response.json({ id: "${ME}", location: { latitude: 18.52, longitude: 73.85 } }); sent++; await new Promise((r) => setTimeout(r, 20)); return Response.json({ places: [{ id: "${ME}" }] }); };
    const { runVisibilityScan } = await import("@/lib/visibility-scan");
    const all = await Promise.all([0, 1, 2, 3].map((i) => runVisibilityScan({ userId: "${u}", loc: i % 2 ? "b2" : "main" }, { keyword: "phrase " + process.pid + " " + i, trigger: "manual" })));
    console.log(JSON.stringify({ ok: all.filter((r) => r.ok).length, sent, why: all.filter((r) => !r.ok).map((r) => r.reason) }));
    await (await import("@/lib/db-pg")).closePool();`;
  const env = { DATABASE_URL: t.url, APP_MODE: "supabase", GRID_POINTS_PER_DAY: "125", PLACES_QPM_GUARD: "1000", GOOGLE_PLACES_API_KEY: process.env.GOOGLE_PLACES_API_KEY! };
  const out = (await Promise.all([1, 2, 3].map(() => inNewProcess(code, env)))).map((x) => JSON.parse(x) as { ok: number; sent: number; why: string[] });
  assert.deepEqual([out.reduce((n, x) => n + x.ok, 0), out.reduce((n, x) => n + x.sent, 0)], [3, 75], JSON.stringify(out));
  assert.deepEqual([...new Set(out.flatMap((x) => x.why))], ["app_limit"]);
  const points = (await Promise.all(["main", "b2"].map((loc) => db.getPlaces({ userId: u, loc })))).flatMap((p) => p.scans).filter((s) => Date.parse(s.at) > Date.now() - 86_400_000).length * 25;
  assert.equal(points, 125);
  assert.ok(await start(free, "main"), "another user is not affected");
});

test("daily allowance: claims alone, a failed scan gives its points back, a finished one is counted once", async () => {
  const u = await owner("claims"), s = { userId: u, loc: "main" };
  process.env.GRID_POINTS_PER_DAY = "100";
  try {
    const claims = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => start(u, "main", undefined, `phrase ${i}`)));
    const won = claims.flatMap((c) => (c.status === "fulfilled" && c.value ? [c.value] : []));
    assert.equal(won.length, 4);
    assert.ok(claims.filter((c) => c.status === "rejected").every((c) => (c as PromiseRejectedResult).reason instanceof runs.DailyPointsTaken));
    assert.equal((await runs.listScanRuns(s)).length, 4, "a refused claim leaves no record");
    await runs.finishScanRun(s, won[0], { status: "failed", reason: "timeout" });
    assert.ok(await start(u, "main", undefined, "one more"));
    await assert.rejects(start(u, "main", undefined, "too many"), runs.DailyPointsTaken);
    // Saved but not yet closed: still one scan, not two.
    await db.updatePlaces(s, (h) => ({ ...h, scans: [{ id: won[1].id, keyword: "x", ranks: Array(25).fill(null), at: new Date().toISOString() }] }));
    await runs.finishScanRun(s, won[2], { status: "failed", reason: "timeout" });
    assert.ok(await start(u, "main", undefined, "fits again"));
    await runs.finishScanRun(s, won[1], { status: "succeeded", measured: 25 });
    await assert.rejects(start(u, "main", undefined, "full"), runs.DailyPointsTaken);
  } finally {
    delete process.env.GRID_POINTS_PER_DAY;
  }
});

test("the scheduled pass cleans up by itself: old scan runs, old finished jobs and stored competitor counts; once a day", async () => {
  await t.admin.query("delete from public.rate_limits; delete from public.jobs; delete from public.visibility_scans");
  const u = await owner("clean", ["main", "b2"]), v = await owner("clean-b");
  const addRun = (user: string, phrase: string, status: string, at: Date, lease: Date | null = null) => t.admin.query(
    `insert into public.visibility_scans (user_id, location_id, phrase, place_id, trigger, status, failure_reason, started_at, finished_at, lease_until, lease_token)
     values ($1, 'main', $2, 'p', 'manual', $3, $4, $5, $6, $7, $8)`, [user, phrase, status, status === "failed" ? "timeout" : null, at, lease ? null : at, lease, lease ? crypto.randomUUID() : null]);
  for (const w of [u, v]) { await addRun(w, "old", "succeeded", day(91)); await addRun(w, "old failed", "failed", day(300)); await addRun(w, "recent", "incomplete", day(89)); }
  await addRun(u, "running", "running", day(200), day(-1));
  await addRun(u, "crashed", "running", day(1), day(1));
  await addRun(u, "crashed long ago", "running", day(120), day(120));

  const addJob = (key: string, status: string, at: Date, loc = "main", kind = "refresh_profile") => t.admin.query(
    `insert into public.jobs (user_id, location_id, kind, key, status, run_at, created_at, updated_at, lease_until, lease_token, last_error) values ($1, $2, $3, $4, $5, $6, $7, $7, $8, $9, 'why')`,
    [u, loc, kind, key, status, day(-400), at, status === "running" ? day(-1) : null, status === "running" ? crypto.randomUUID() : null]);
  for (const st of ["queued", "waiting", "running"]) await addJob(`${st} 500`, st, day(500));
  for (const st of ["succeeded", "cancelled", "failed"]) { for (const d of [500, 181, 91, 89]) await addJob(`${st} ${d}`, st, day(d)); await addJob(`${st} only one`, st, day(500), "b2"); }

  const counted = { id: "c1", keyword: "x", ranks: Array(25).fill(1), at: day(1).toISOString(), leaders: [{ id: "ChIJrival00001", top3: 9, found: 12, avg: 2.5 }] };
  await t.admin.query("insert into public.location_records (user_id, location_id, key, value) values ($1, 'main', 'places', $2), ($1, 'main', 'reports', $3)",
    [u, JSON.stringify({ profileScores: [{ score: 70, at: "t" }], scans: [counted] }), JSON.stringify([{ id: "r", sections: [{ lines: ["own", '"x" competitors since the scan before: 1 gained'] }] }])]);

  const { runJobs } = await import("@/lib/job-handlers");
  const runPass = () => runJobs({ userIds: [u] });
  // The live test jobs are not due, so nothing else runs. Two servers at once:
  await Promise.all([runPass(), runPass()]);
  const left = async (w: string) => (await t.admin.query("select phrase, status, failure_reason from public.visibility_scans where user_id = $1 order by phrase", [w])).rows.map((r) => `${r.phrase}=${r.status}`);
  assert.deepEqual(await left(u), ["crashed=failed", "recent=incomplete", "running=running"]);
  assert.deepEqual(await left(v), ["recent=incomplete"], "a user who never scans again is cleaned too");
  const keys = (await t.admin.query("select key from public.jobs where user_id = $1 and kind = 'refresh_profile' order by key", [u])).rows.map((r) => r.key);
  assert.deepEqual(keys, ["cancelled 89", "cancelled only one", "failed 89", "failed 91", "failed only one", "queued 500", "running 500", "succeeded 89", "succeeded only one", "waiting 500"]);
  const stored = (await t.admin.query("select key, value from public.location_records where user_id = $1 and key in ('places', 'reports') order by key", [u])).rows.map((r) => r.value);
  stored[1] = stored[1].filter((r: { id: string }) => r.id === "r"); // The pass also made last month's report.
  assert.deepEqual(stored, [{ profileScores: [{ score: 70, at: "t" }], scans: [{ ...counted, leaders: [{ id: "ChIJrival00001" }] }] }, [{ id: "r", sections: [{ lines: ["own"] }] }]]);

  // Once a day: a second pass does nothing until the day is over.
  await addRun(u, "later", "succeeded", day(95));
  await runPass();
  assert.ok((await left(u)).includes("later=succeeded"));
  await t.admin.query("update public.rate_limits set reset_at = now() where key like 'daily:%'");
  await runPass();
  assert.ok(!(await left(u)).includes("later=succeeded"));
});

test("job clean-up works in steps and leaves a job that another server is using", async () => {
  const { pgPruneJobs } = await import("@/lib/jobs-pg");
  await t.admin.query("delete from public.jobs");
  const u = await owner("steps");
  await t.admin.query("insert into public.jobs (user_id, location_id, kind, key, status, run_at, updated_at) select $1, 'main', 'review_sweep', 'k' || i, 'succeeded', now(), now() - make_interval(days => 100 + i) from generate_series(1, 25) i", [u]);
  const c = await t.admin.connect();
  try {
    await c.query("begin");
    await c.query("select 1 from public.jobs where key = 'k20' for update");
    assert.equal(await pgPruneJobs(new Date(), 10), 23, "all but the latest and the one in use");
  } finally {
    await c.query("rollback");
    c.release();
  }
  assert.equal(await pgPruneJobs(), 1);
  assert.deepEqual((await t.admin.query("select key from public.jobs")).rows, [{ key: "k1" }]);
});

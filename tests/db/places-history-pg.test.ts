import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { authUser, inNewProcess, startPostgres, useSupabaseMode, type TestDb } from "./harness";
import type { GridScan } from "@/lib/types";

// Grid scans, audits and comparisons in Supabase mode, against a real local PostgreSQL with the production schema.

let t: TestDb;
let db: typeof import("@/lib/store").db;
let h: typeof import("@/lib/places-history");
before(async () => {
  t = await startPostgres();
  useSupabaseMode(t.url);
  process.env.DATABASE_POOL_MAX = "8";
  db = (await import("@/lib/store")).db;
  h = await import("@/lib/places-history");
});
after(async () => {
  await (await import("@/lib/db-pg")).closePool();
  await t.stop();
});

const A = "ChIJlistingA01", NOW = new Date().toISOString(), centre = { lat: 18.5204, lng: 73.8567 };
const biz = (name: string) => ({ name, website: "", location: "Pune", category: "Salon", type: "general" as const, audit: {}, createdAt: "" });
const scan = (id: string): GridScan => ({
  id, keyword: "k", size: 5, maxKm: 3, source: "places_new", language: "en", region: "IN", centreSource: "listing", centre, at: NOW, placeId: A,
  ranks: Array.from({ length: 25 }, (_, i) => (i < 2 ? null : i)),
  points: Array.from({ length: 25 }, (_, i) => (i === 0 ? { status: "failed", error: "quota", at: NOW, ...centre } : i === 1 ? { status: "not_found", count: 7, at: NOW, ...centre } : { status: "found", rank: i, count: 20, at: NOW, ...centre })),
});

test("a scan is stored and read back exactly: found, not found and failed stay different", async () => {
  const s = { userId: await authUser(t.admin, "grid-a@example.test"), loc: "main" };
  await db.saveBusiness(s, biz("A"));
  await h.recordScan(s, scan("s1"));
  assert.deepEqual((await db.getPlaces(s)).scans, [scan("s1")]);
});

test("two server instances finishing scans, audits and comparisons at once lose nothing", async () => {
  const s = { userId: await authUser(t.admin, "grid-race@example.test"), loc: "main" };
  await db.saveBusiness(s, biz("Race"));
  const other = inNewProcess(
    `const h = await import("@/lib/places-history");
     const s = ${JSON.stringify(s)}, scan = ${JSON.stringify(scan("x"))};
     await Promise.all(Array.from({ length: 10 }, (_, n) => h.recordScan(s, { ...scan, id: "other" + n })));
     await (await import("@/lib/db-pg")).closePool();
     console.log("done");`,
    { DATABASE_URL: t.url, APP_MODE: "supabase", DATABASE_POOL_MAX: "5" },
  );
  for (let n = 0; n < 10; n++) {
    await Promise.all([h.recordAudit(s, { score: n, at: NOW, placeId: A }), h.recordComparison(s, { at: NOW, query: `q${n}`, position: 1, compared: 9, metrics: [], placeId: A }), h.recordScan(s, scan(`mine${n}`))]);
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal(await other, "done");
  const p = await db.getPlaces(s);
  assert.equal(new Set(p.scans.map((x) => x.id)).size, 20);
  assert.deepEqual([p.profileScores.length, p.competitors!.length], [10, 10]);
});

test("scans and confirmed positions belong to one location of one user, in the app and under Row Level Security", async () => {
  const a = await authUser(t.admin, "grid-rls-a@example.test"), b = await authUser(t.admin, "grid-rls-b@example.test");
  await db.saveBusiness({ userId: a, loc: "main" }, biz("A main"));
  await db.updateLocations(a, (i) => ({ ...i, ids: [...i.ids, "b2"] }));
  await db.saveBusiness({ userId: a, loc: "b2" }, biz("A branch"));
  await db.saveBusiness({ userId: b, loc: "main" }, biz("B"));
  await h.recordScan({ userId: a, loc: "main" }, scan("a-main"));
  await h.recordScan({ userId: a, loc: "b2" }, scan("a-branch"));
  await h.recordOwnCentre({ userId: a, loc: "b2" }, A, centre);
  await h.recordScan({ userId: b, loc: "main" }, scan("b-main"));
  const ids = async (userId: string, loc: string) => (await db.getPlaces({ userId, loc })).scans.map((x) => x.id);
  assert.deepEqual([await ids(a, "main"), await ids(a, "b2"), await ids(b, "main"), await ids(b, "b2")], [["a-main"], ["a-branch"], ["b-main"], []]);
  assert.equal((await db.getPlaces({ userId: a, loc: "main" })).ownCentre, undefined);

  const c = await t.admin.connect();
  try {
    const as = async (role: string, sub: string, sql: string) => {
      await c.query("begin");
      try {
        await c.query(`set local role ${role}`);
        await c.query("select set_config('request.jwt.claim.sub', $1, true)", [sub]);
        return await c.query(sql);
      } finally {
        await c.query("rollback");
      }
    };
    const read = "select value->'scans'->0->>'id' as id from public.location_records where key = 'places' order by 1";
    assert.deepEqual((await as("authenticated", a, read)).rows.map((r) => r.id), ["a-branch", "a-main"]);
    assert.deepEqual((await as("authenticated", b, read)).rows.map((r) => r.id), ["b-main"]);
    assert.equal((await as("anon", "", read)).rows.length, 0);
    const write = await as("authenticated", b, "update public.location_records set value = '{}'::jsonb where key = 'places'").then((r) => r.rowCount, (e: Error) => e.message);
    assert.ok(write === 0 || /permission denied|row-level security/.test(String(write)), String(write));
  } finally {
    c.release();
  }
  assert.deepEqual(await ids(a, "main"), ["a-main"]);
});

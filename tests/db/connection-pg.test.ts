import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { authUser, startPostgres, useSupabaseMode, type TestDb } from "./harness";

// Lost database connections, made on purpose by a proxy between the app and a real (local, throwaway) PostgreSQL:
// cut while connecting, while idle, and after the database ran a statement but before its answer arrived.

let t: TestDb;
type Pg = typeof import("@/lib/db-pg");
let pg: Pg;
let user = "";
const open = new Set<net.Socket>();
let proxy: net.Server;
/** Cut this many of the next new connections before they are usable. */
let refuse = 0;
/** Cut the connection when a statement containing this text has been run by the database, once. */
let loseAnswerTo: string | null = null;
let connects = 0;

before(async () => {
  t = await startPostgres();
  const upstreamPort = Number(new URL(t.url).port);
  proxy = net.createServer((client) => {
    connects++;
    open.add(client);
    client.on("close", () => open.delete(client));
    client.on("error", () => undefined);
    if (refuse > 0) { refuse--; client.once("data", () => client.destroy()); return; }
    const up = net.connect(upstreamPort, "127.0.0.1");
    let losing = false;
    client.on("data", (b) => {
      if (loseAnswerTo && b.toString("latin1").includes(loseAnswerTo)) { losing = true; loseAnswerTo = null; }
      up.write(b);
    });
    // The answer proves the database ran it; the app never sees it.
    up.on("data", (b) => { if (losing) client.destroy(); else client.write(b); });
    up.on("error", () => client.destroy());
    up.on("close", () => client.destroy());
    client.on("close", () => up.destroy());
  });
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
  const u = new URL(t.url);
  u.port = String((proxy.address() as net.AddressInfo).port);
  useSupabaseMode(u.toString());
  process.env.DATABASE_POOL_MAX = "3";
  pg = await import("@/lib/db-pg");
  user = await authUser(t.admin, "lost@example.test");
  await t.admin.query("create table public.once_only (id serial, note text)");
});
after(async () => {
  await pg.closePool();
  proxy.close();
  await t.stop();
});
beforeEach(() => { refuse = 0; loseAnswerTo = null; });

const LOST = /terminated|ECONNRESET|connection/i;
const add = () => pg.pgUpdate<{ n: number }>(user, "share_events", { n: 0 }, (c) => ({ n: c.n + 1 }));
const stored = async () => (await t.admin.query("select value->>'n' as n from public.location_records where user_id = $1 and key = 'share_events'", [user])).rows[0]?.n;

test("a connection cut while it is being opened is opened again, for reads and for writes", async () => {
  await pg.closePool();
  refuse = 2;
  await add();
  assert.equal(await stored(), "1", "written once");
  await pg.closePool();
  refuse = 2;
  assert.deepEqual(await pg.pgGet(user, "share_events", null), { n: 1 });
});

test("idle connections cut by the other side: the next read works and the server does not crash", async () => {
  const crashes: unknown[] = [];
  const onCrash = (e: unknown) => crashes.push(e);
  process.on("uncaughtException", onCrash);
  try {
    await Promise.all([1, 2, 3].map(() => pg.pgGet(user, "share_events", null)));
    for (const s of open) s.resetAndDestroy();
    assert.deepEqual(await pg.pgGet(user, "share_events", null), { n: 1 }, "asked at once, before the app has noticed");
    for (const s of open) s.resetAndDestroy();
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(await pg.pgGet(user, "share_events", null), { n: 1 }, "asked after it noticed");
    assert.deepEqual(crashes, []);
  } finally {
    process.off("uncaughtException", onCrash);
  }
});

test("a read whose answer was lost is asked once more", async () => {
  loseAnswerTo = "from public.location_records";
  assert.deepEqual(await pg.pgGet(user, "share_events", null), { n: 1 });
  loseAnswerTo = "union all";
  assert.deepEqual(await pg.pgGetMany(user, ["share_events"]), { share_events: { n: 1 } });
});

test("a write whose answer was lost is never repeated: the error is reported and it ran once", async () => {
  loseAnswerTo = "insert into public.once_only";
  await assert.rejects(pg.query("insert into public.once_only (note) values ($1)", ["a"]), LOST);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await t.admin.query("select count(*)::int as n from public.once_only")).rows[0].n, 1);
  // The hardest case: the commit happened, only its answer was lost.
  const crashes: unknown[] = [];
  const onCrash = (e: unknown) => crashes.push(e);
  process.on("uncaughtException", onCrash);
  try {
    loseAnswerTo = "commit";
    await assert.rejects(add(), LOST);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(await stored(), "2", "added once, not twice");
    // Cut in the middle: nothing is saved.
    loseAnswerTo = "insert into public.location_records";
    await assert.rejects(add(), LOST);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(await stored(), "2", "rolled back");
    assert.deepEqual(crashes, [], "a connection lost inside a transaction does not crash the server");
  } finally {
    process.off("uncaughtException", onCrash);
  }
});

test("a connection found dead at 'begin' is replaced: nothing had run yet, and the change is made once", async () => {
  let ran = 0;
  loseAnswerTo = "begin";
  await pg.pgUpdate<{ n: number }>(user, "share_events", { n: 0 }, (c) => (ran++, { n: c.n + 1 }));
  assert.equal(ran, 1);
  assert.equal(await stored(), "3");
});

test("an ordinary database error is not retried", async () => {
  await pg.pgGet(user, "share_events", null);
  const before = connects;
  await assert.rejects(pg.read("select 1 / 0"), /division by zero/);
  assert.ok(connects - before <= 1);
});

test("while the database stays unreachable the error is reported, never an empty value, and no connection leaks", async () => {
  await pg.closePool();
  refuse = 1000;
  const from = connects;
  await assert.rejects(pg.pgGet(user, "share_events", "nothing saved"), LOST);
  assert.equal(connects - from, 3, "three tries, then it stops");
  await Promise.allSettled(Array.from({ length: 6 }, () => add()));
  refuse = 0;
  assert.equal(await stored(), "3", "nothing was written");
  assert.deepEqual(await Promise.all(Array.from({ length: 9 }, () => pg.pgGet(user, "share_events", null))), Array(9).fill({ n: 3 }));
  const p = pg.pool();
  assert.ok(p.totalCount <= 3, "within the pool size");
  assert.equal(p.waitingCount, 0);
  assert.equal(p.idleCount, p.totalCount, "every connection was given back");
});

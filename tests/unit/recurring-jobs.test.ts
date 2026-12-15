import { before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Job, JobKind } from "@/lib/types";

// The planner runs every minute. A recurring job that failed for good must not be queued again by it, and an ongoing
// problem must not send an email per failed run. Demo store in a temporary folder; email goes to a fake Resend.
process.chdir(mkdtempSync(path.join(os.tmpdir(), "gmb-recurring-")));
process.env.APP_MODE = "demo";
process.env.SESSION_SECRET = "s".repeat(40);
process.env.AUTH_EMAIL = "owner@example.test";
delete process.env.TRUSTED_PROXY_HOPS;

const MIN = 60_000;
let jobs: typeof import("@/lib/jobs"), handlers: typeof import("@/lib/job-handlers"), store: typeof import("@/lib/store");
before(async () => {
  store = await import("@/lib/store");
  jobs = await import("@/lib/jobs");
  handlers = await import("@/lib/job-handlers");
});
const biz = (extra: object = {}) => ({ name: "Clinic", website: "", location: "Pune", category: "Dentist", type: "healthcare" as const, audit: {}, createdAt: "2026-01-01T00:00:00Z", ...extra });
const of = async (u: string, kind: JobKind) => (await jobs.listJobs(u)).filter((j) => j.kind === kind);

/** The cron, minute by minute: plan, then run what is due. Returns the permanent failures the owner would hear about. */
async function cron(u: string, from: Date, minutes: number, run: Parameters<typeof jobs.runDueJobs>[0], onFailed?: (u: string, j: Job) => Promise<unknown>) {
  const failures: Job[] = [];
  for (let i = 0; i < minutes; i++) {
    const at = new Date(from.getTime() + i * MIN);
    await handlers.planRecurring(u, at);
    await jobs.runDueJobs(run, { userIds: [u], at, onFailed: async (id, j) => { failures.push(j); await onFailed?.(id, j); } });
  }
  return failures;
}

test("a monthly report that failed for good is not queued again every minute, and is reported once", async () => {
  const u = "recurring-report";
  await store.db.saveBusiness({ userId: u, loc: "main" }, biz());
  const failures = await cron(u, new Date("2026-12-05T10:00:00Z"), 30, { monthly_report: async () => ({ status: "failed", message: "cannot" }) });
  assert.equal(failures.length, 1);
  assert.equal((await of(u, "monthly_report")).filter((j) => j.key.endsWith("2026-11")).length, 1);
});

test("legitimate retries still happen: back-off, then success, or one final failure after the last attempt", async () => {
  const u = "recurring-retry";
  await store.db.saveBusiness({ userId: u, loc: "main" }, biz());
  let calls = 0;
  const flaky = await cron(u, new Date("2026-12-05T10:00:00Z"), 60, { monthly_report: async () => (++calls < 3 ? { status: "retry", message: "busy" } : { status: "succeeded", message: "made" }) });
  assert.deepEqual([calls, flaky.length], [3, 0], "tried at once, after 5 and after 30 minutes");
  assert.equal((await of(u, "monthly_report")).find((j) => j.key.endsWith("2026-11"))!.status, "succeeded");

  const v = "recurring-exhausted";
  await store.db.saveBusiness({ userId: v, loc: "main" }, biz());
  let tries = 0;
  const gone = await cron(v, new Date("2026-12-05T10:00:00Z"), 400, { monthly_report: async () => { tries++; return { status: "retry", message: "busy" }; } });
  assert.deepEqual([tries, gone.length], [4, 1], "four attempts in all, then it stays failed");
});

test("the next period's job is still planned after a failure", async () => {
  const u = "recurring-next";
  await store.db.saveBusiness({ userId: u, loc: "main" }, biz());
  const fail = { monthly_report: async () => ({ status: "failed" as const, message: "cannot" }) };
  await cron(u, new Date("2026-12-05T10:00:00Z"), 3, fail);
  const next = await cron(u, new Date("2027-01-01T03:00:00Z"), 3, fail);
  assert.deepEqual(next.map((j) => j.key), ["monthly_report:main:2026-12"], "December's own report runs, November's does not come back");
});

test("enqueue: only planner jobs stay failed; an owner's post with the same key can be scheduled again", async () => {
  const u = "recurring-once", at = new Date("2026-12-05T10:00:00Z");
  const add = (once: boolean) => jobs.enqueue(u, { kind: "publish_post", loc: "main", key: "k", runAt: at, once });
  const first = await add(false);
  await jobs.runDueJobs({ publish_post: async () => ({ status: "failed", message: "no" }) }, { userIds: [u], at });
  assert.equal((await add(true)).id, first.id, "once: the failed job is returned");
  assert.notEqual((await add(false)).id, first.id);
});

test("an outage lasting hours: review checks keep their half-hour rhythm, but the owner gets one email, not one per run", async () => {
  const u = "recurring-sweep", scope = { userId: u, loc: "main" };
  const { defaultAutomation } = await import("@/lib/review-safety");
  await store.db.saveBusiness(scope, biz({ automation: { ...defaultAutomation(), replies: "approval" } }));
  const { alertOnce } = await import("@/lib/notify");
  let emails = 0;
  const failures = await cron(u, new Date("2026-12-05T10:00:00Z"), 180, { review_sweep: async () => ({ status: "failed", message: "Google refused" }), monthly_report: async () => ({ status: "succeeded", message: "" }) },
    async (id, j) => { if (await alertOnce(id, j)) emails++; });
  assert.ok(failures.length >= 5 && failures.length <= 7, `one run per half hour, not per minute (${failures.length})`);
  assert.equal(emails, 1);
  // Another location, and another kind of job, are separate problems.
  assert.equal(await alertOnce(u, { ...failures[0], loc: "b2" }), true);
  assert.equal(await alertOnce(u, { ...failures[0], kind: "refresh_profile" }), true);
  assert.equal(await alertOnce(u, { ...failures[0], kind: "publish_post" }), true);
  assert.equal(await alertOnce(u, { ...failures[0], kind: "publish_post" }), true, "every failed post is reported");
});

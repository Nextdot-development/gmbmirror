import { inflateSync } from "node:zlib";
import type { Page } from "@playwright/test";
import { aiCalls, connectGoogle, expect, GBP_URL, gbpCalls, gridSearches, gbpMode, localInput, mockAI, nameReads, PLACE, placesMode, readData, retype, runJobs, setGoogleListing, sideways, submit, test, writeData } from "./support/fixtures";

// Pre-OAuth completion: 5x5 visibility grid with cost controls and competitor movement, removing one location, Hindi
// report PDFs, and recovery of a scheduled post whose answer from Google was lost. Google is the test stand-in.

const section = (page: Page, headingId: string) => page.locator("section", { has: page.locator(`#${headingId}`) });
const HOUR = 3600_000;

/** The decompressed page content of a Unicode PDF: every glyph drawn, as hex glyph IDs. */
function drawnGlyphs(pdf: Buffer): string[] {
  const out: string[] = [];
  const bin = pdf.toString("latin1");
  for (const m of bin.matchAll(/stream\n/g)) {
    const start = m.index! + m[0].length;
    const end = bin.indexOf("\nendstream", start);
    try {
      const text = inflateSync(pdf.subarray(start, end)).toString("latin1");
      for (const g of text.matchAll(/<([0-9A-F]{4})> Tj/g)) out.push(g[1]);
    } catch {
      // Not a deflated stream.
    }
  }
  return out;
}


async function gridScan(page: Page, keyword = "hospital") {
  await page.goto("/app/local-visibility");
  await page.locator("#g-keyword").fill(keyword);
  await submit(page, section(page, "grid-h").getByRole("button", { name: "Scan my area" }));
}
/** Kilometres between two points (short distances). */
const km = (a: { latitude: number; longitude: number }, b: { latitude: number; longitude: number }) =>
  Math.hypot((a.latitude - b.latitude) * 111.32, (a.longitude - b.longitude) * 111.32 * Math.cos((a.latitude * Math.PI) / 180));

test.describe("visibility grid", () => {
  test.beforeEach(async () => placesMode({ reset: true }));

  test("25 points within 3 km, cost shown, competitors recorded at no extra cost, names shown once loaded, movement between scans", async ({ page, account }) => {
    await mockAI("named"); // also clears the prompts recorded so far
    await setGoogleListing(page, PLACE.hospital);
    await page.goto("/app/local-visibility");
    await expect(page.getByTestId("grid-cost")).toContainText("Checks 25 spots within 3 km of you. 20 of 20 scans left today.");
    await expect(section(page, "grid-h")).toContainText("not your Google Maps ranking");

    // Outer ring 11th or worse, inner ring 2nd, centre 1st.
    const ring = (r: number, c: number) => Math.max(Math.abs(r - 2), Math.abs(c - 2));
    const grid = Array.from({ length: 25 }, (_, i) => [1, 2, 11][ring(Math.floor(i / 5), i % 5)]);
    await placesMode({ grid });
    await gridScan(page);
    const box = section(page, "grid-h");
    await expect(box).toContainText("Scan saved. 19 scans left today.");
    await expect(box).toContainText("within 3 km");
    await expect(page.getByTestId("rank-grid")).toHaveAttribute("data-points", "25");
    await expect(page.getByTestId("rank-grid").locator("> div")).toHaveCount(25);
    await expect(page.getByTestId("rank-grid").locator("> div").nth(12)).toContainText("You");
    await expect(page.getByTestId("rank-grid").locator("> div").nth(12)).toContainText("1");
    await expect(page.getByTestId("rank-grid").locator("> div").nth(0)).toContainText("11");
    expect(await sideways(page)).toBe(0);

    // What Google was really asked: IDs only (free), English, India, and no point farther than 3 km.
    const asked = (await gridSearches()).filter((q) => q.textQuery === "hospital");
    expect(asked.length).toBeGreaterThanOrEqual(25);
    for (const q of asked) {
      expect([q.mask, q.languageCode, q.regionCode, q.includePureServiceAreaBusinesses]).toEqual(["places.id", "en", "IN", true]);
      expect(km({ latitude: 18.52, longitude: 73.85 }, q.locationBias.circle.center)).toBeLessThanOrEqual(3);
    }

    // Claude reads a new scan without being asked: checked, saved with the scan, and without competitor IDs or coordinates.
    const reading = page.getByTestId("scan-reading");
    await expect(reading).toContainText("Mock Claude: you fade away from your address");
    await expect(reading.locator("ol > li")).toHaveCount(1); // the action promising a position is left out
    await expect(reading).toContainText("An interpretation, not data from Google.");
    const sent = (await aiCalls()).filter((c) => c.system.startsWith("You read local visibility scans"));
    expect(sent).toHaveLength(1);
    expect(sent[0].user).not.toMatch(/ChIJ|18\.52|Nearby business/);
    expect(account.data().places.scans[0].reading.actions).toHaveLength(1);
    await reading.getByRole("button", { name: "Use the phrase children's hospital" }).click();
    await expect(page.locator("#g-keyword")).toHaveValue("children's hospital");

    // Competitors from the same results: counts shown live, only IDs stored.
    const comp = page.getByTestId("grid-competitors");
    await expect(comp.locator("li[data-leader]")).toHaveCount(5);
    const saved = account.data().places.scans[0];
    expect(saved).toMatchObject({ size: 5, maxKm: 3, source: "places_new", language: "en", region: "IN", centreSource: "listing", placeId: PLACE.hospital });
    expect(saved.ranks).toHaveLength(25);
    expect(saved.points).toHaveLength(25);
    expect(saved.points[0]).toMatchObject({ status: "found", rank: 11, count: 20 });
    expect(saved.leaders).toHaveLength(5);
    expect(saved.leaders.every((l: object) => Object.keys(l).join() === "id"), "no counts or positions").toBe(true);
    await expect(comp.locator("li[data-leader]").first()).toContainText("avg #");
    await expect(comp.locator("[data-you]")).toBeVisible();
    expect(JSON.stringify(saved)).not.toContain("Nearby business");
    // The real names arrive by themselves: one name-only request per business, none of them a grid search.
    const names = comp.locator("[data-name]");
    await expect(names).toHaveCount(5);
    await expect(names.first()).toContainText("Nearby business");
    await expect(comp).not.toContainText(/Competitor [A-E]/);
    const read = await nameReads();
    expect(read).toHaveLength(new Set(read.map((x) => x.id)).size);
    expect(read.every((x) => x.mask === "displayName")).toBe(true);
    // Opening the page again asks Google for nothing: no scan, no names.
    const searches = (await gridSearches()).length;
    await page.reload();
    await expect(names).toHaveCount(5);
    await expect(comp).toContainText("not saved");
    await expect(comp).not.toContainText("avg #");
    expect(await nameReads()).toHaveLength(read.length);
    expect(await gridSearches()).toHaveLength(searches);
    expect(JSON.stringify(account.data().places)).not.toContain("Nearby business");

    // A second scan of the same series, with other businesses leading: the owner's own movement and the new leaders are shown.
    await placesMode({ grid, shift: 3 });
    await gridScan(page);
    await expect(page.getByTestId("scan-change")).toContainText("seen no change");
    await expect(comp.locator("li[data-leader]").first()).toContainText("avg #");
    await expect(names).toHaveCount(5);
    await expect(comp.getByRole("alert")).toHaveCount(0);
    const all = await nameReads();
    expect(all, "only the new leaders were asked for").toHaveLength(new Set(all.map((x) => x.id)).size);

    // The old limits refused the third scan in an hour and the fourth in a day.
    for (const left of [17, 16]) {
      await gridScan(page);
      await expect(box).toContainText(`Scan saved. ${left} scans left today.`);
    }
    await box.getByText("How this is measured, and earlier scans").click();
    await expect(box.getByRole("list", { name: "Earlier scans" })).toContainText("within 3 km, 5 x 5, in the results at 25 of 25 points");
  });

  test("competitor names: loading state, Google's quota error, a manual retry, and no repeated requests", async ({ page, account, consoleErrors }, info) => {
    await setGoogleListing(page, PLACE.hospital);
    // Businesses no other test or device run asks about, so none of these names is in the server's short cache.
    await placesMode({ grid: Array(25).fill(null), shift: info.project.name === "mobile" ? 14 : 8, names: "quota" });
    await gridScan(page);
    const comp = page.getByTestId("grid-competitors"), retry = comp.getByRole("button", { name: "Try again" });
    await expect(comp.getByRole("alert")).toContainText("Google's own quota");
    await expect(comp.getByRole("alert")).toContainText("not your GMBmirror limit");
    await expect(comp.locator("li[data-leader]").first()).toContainText("Name not loaded");
    await expect(comp.locator("li[data-leader]").first()).toContainText("25");
    const failed = (await nameReads()).length, searches = (await gridSearches()).length;
    expect(failed).toBe(5);
    // The browser logs the failed answer itself; that one line is expected, anything else still fails the test.
    expect(consoleErrors.splice(0)).toEqual([expect.stringContaining("503")]);
    await page.waitForTimeout(1500);
    expect((await nameReads()).length, "nothing is retried by itself").toBe(failed);
    await placesMode({ names: "slow" });
    await retry.click();
    await expect(comp.getByRole("button", { name: "Loading names" })).toBeDisabled();
    await expect(comp.getByRole("img", { name: "Loading name" })).toHaveCount(5);
    await expect(comp.locator("[data-name]")).toHaveCount(5);
    await expect(comp.getByRole("alert")).toHaveCount(0);
    expect((await gridSearches()).length, "names never start a scan").toBe(searches);
    expect(JSON.stringify(account.data())).not.toContain("Nearby business");
    await page.setViewportSize({ width: 375, height: 800 });
    expect(await sideways(page)).toBe(0);
  });

  test("competitor names endpoint: only signed in, and only for the owner's own scans", async ({ page, account, playwright, baseURL }) => {
    expect(account.id).toBeTruthy(); // signs the page in
    const url = "/api/local-visibility/competitor-names";
    const stranger = await playwright.request.newContext({ baseURL });
    const out = await stranger.post(url, { data: { scanId: "x" } });
    expect([out.status(), (await out.json()).names]).toEqual([401, undefined]);
    await stranger.dispose();
    expect((await page.request.post(url, { data: {} })).status()).toBe(400);
    expect((await page.request.post(url, { data: { scanId: "someone-elses", placeIds: [PLACE.hospital] } })).status()).toBe(404);
    expect(await nameReads()).toHaveLength(0);
  });

  test("Google's quota runs out during a scan: measured spots are kept and the reason is said", async ({ page, account }) => {
    await setGoogleListing(page, PLACE.hospital);
    await placesMode({ grid: Array(25).fill(2), quotaCells: [17] });
    await gridScan(page);
    await expect(section(page, "grid-h")).toContainText("Google's own quota ran out (not your GMBmirror limit), so 6 of 25 spots were not measured");
    await expect(page.locator('[data-testid="rank-grid"] > [data-status="found"]')).toHaveCount(19);
    expect(await gridSearches()).toHaveLength(20);
    expect(account.data().places.scans[0].points.filter((x: { error?: string }) => x.error === "quota")).toHaveLength(6);
    expect(account.data().visibility_scans).toMatchObject([{ status: "succeeded", measured: 19, total: 25, trigger: "manual" }]);
    // After Google's retry time (1 second here) scans work again.
    await placesMode({ quotaCells: [] });
    await page.waitForTimeout(1200);
    await gridScan(page);
    await expect(section(page, "grid-h")).toContainText("Scan saved. 18 scans left today.");
  });

  test("a point Google did not answer is not shown as not found, and neither gets a position", async ({ page, account }) => {
    await setGoogleListing(page, PLACE.hospital);
    const grid = Array.from({ length: 25 }, (_, i) => (i === 24 ? null : 4));
    await placesMode({ grid, failCells: [0, 7] });
    await gridScan(page);
    const box = section(page, "grid-h"), cells = page.getByTestId("rank-grid").locator("> div");
    await expect(box).toContainText("Google did not answer, so 2 of 25 spots were not measured");
    await expect(cells.nth(0)).toHaveAttribute("data-status", "failed");
    await expect(cells.nth(0)).toHaveAttribute("title", /no answer from Google/);
    await expect(cells.nth(24)).toHaveAttribute("data-status", "not_found");
    await expect(cells.nth(24)).toHaveAttribute("title", "3.0 km south-east: not showing in 20 results");
    await expect(box.getByRole("list", { name: "Spots by position" })).toContainText("Not showing: 1");
    await expect(box).not.toContainText("20+");
    const p = account.data().places.scans[0].points;
    expect([p[0].status, p[0].rank, p[0].count, p[0].error]).toEqual(["failed", undefined, undefined, "unavailable"]);
    expect([p[24].status, p[24].rank, p[24].count]).toEqual(["not_found", undefined, 20]);
    // The points measured are the denominator on the dashboard too.
    await page.goto("/app");
    await expect(page.getByRole("list", { name: "Measures" })).toContainText("Top 3 at 0 of 23 points");
  });

  test("a reading with a figure that is not in the scan is refused, and the owner can ask again", async ({ page, account }) => {
    await setGoogleListing(page, PLACE.hospital);
    await mockAI("reading-bad");
    await placesMode({ grid: Array.from({ length: 25 }, (_, i) => (i === 12 ? 20 : null)) });
    await gridScan(page);
    const reading = page.getByTestId("scan-reading");
    await expect(reading).toContainText("You only appear right at your own address.");
    await expect(page.getByTestId("verdict")).toContainText("Barely showing up");
    await expect(reading).toContainText("did not pass our checks");
    await expect(reading).not.toContainText("77");
    expect(account.data().places.scans[0].reading).toBeUndefined();
    await mockAI("ok");
    await reading.getByRole("button", { name: "Try again" }).click();
    await expect(reading).toContainText("Mock Claude: you fade away");
    await page.setViewportSize({ width: 375, height: 800 });
    expect(await sideways(page)).toBe(0);
  });

  test("no public address: nothing is scanned until the owner confirms the location, and that point is then used", async ({ page, account }) => {
    await setGoogleListing(page, "ChIJe2eMobile000001");
    await gridScan(page, "mobile repair");
    const box = section(page, "grid-h");
    await expect(box).toContainText("Google shows no public address for this business");
    expect((await gridSearches()).filter((q) => q.textQuery === "mobile repair")).toHaveLength(0);
    expect(account.data().places?.scans ?? []).toHaveLength(0);

    const form = page.getByTestId("confirm-centre");
    await form.locator("#g-point").fill("73.8567, 18.5204");
    await form.getByRole("checkbox").check();
    await submit(page, form.getByRole("button", { name: "Confirm location" }));
    await expect(form).toContainText("look swapped");
    await form.locator("#g-point").fill("18.5204, 73.8567");
    await form.getByRole("checkbox").check();
    await submit(page, form.getByRole("button", { name: "Confirm location" }));
    await expect(page.getByTestId("confirm-centre")).toContainText("Your confirmed business location");

    await gridScan(page, "mobile repair");
    await expect(box).toContainText("Scan saved");
    await expect(box).toContainText("The middle is the location you confirmed.");
    expect(account.data().places.scans[0]).toMatchObject({ centreSource: "owner", centre: { lat: 18.5204, lng: 73.8567 } });
    for (const q of (await gridSearches()).filter((x) => x.textQuery === "mobile repair"))
      expect(km({ latitude: 18.5204, longitude: 73.8567 }, q.locationBias.circle.center)).toBeLessThanOrEqual(3);
  });

  test("the daily allowance counts every location's scans; a scan that does not fit is refused before any Google request", async ({ page, account }) => {
    await setGoogleListing(page, PLACE.hospital);
    // 484 points already used today by another location of the same account, on scans saved before the grid was fixed.
    const d = readData();
    const now = new Date().toISOString();
    d[account.id].locations = { active: "main", ids: ["main", "branch2"] };
    d[account.id]["loc:branch2:business"] = { name: "Branch", website: "", location: "Pune", category: "Hospital", type: "healthcare", audit: {}, createdAt: now };
    d[account.id]["loc:branch2:places"] = { profileScores: [], scans: [...Array(19).fill(25), 9].map((n, i) => ({ id: `x${i}`, keyword: "x", radiusKm: 1, size: n === 25 ? 5 : 3, ranks: Array(n).fill(null), at: now })) };
    d[account.id].places = { profileScores: [], scans: [{ id: "old", keyword: "old phrase", radiusKm: 3, ranks: [1, 2, null, 4, 1, 6, 7, 8, 9], at: "2026-11-01T10:00:00Z" }] };
    writeData(d);
    await page.goto("/app/local-visibility");
    await expect(page.getByTestId("grid-cost")).toContainText("0 of 20 scans left today");
    // An old 3x3 scan still opens, says what its distance meant, and is not compared.
    await expect(page.getByTestId("rank-grid")).toHaveAttribute("data-points", "9");
    await expect(section(page, "grid-h")).toContainText("from 9 spots, 3 km between points");
    await expect(section(page, "grid-h")).toContainText("it is not compared with other scans");
    await gridScan(page);
    await expect(section(page, "grid-h").getByRole("alert")).toContainText("This scan needs 25 grid points, and 16 of your 500 daily points are left (all locations together). The next scan will fit in about 2");
    expect(account.data().places.scans).toHaveLength(1);
  });
});

test("removing a location: name must be typed, only that location's data goes, the other stays; the last one cannot be removed", async ({ page, account }) => {
  // A second location, set up by hand.
  await page.goto("/app/locations");
  await submit(page, "Add a location by hand");
  await page.waitForURL(/\/app\/onboarding$/);
  await page.locator("#f-name").fill("Zentrix Patia Branch");
  await page.locator("#f-location").fill("Bhubaneswar");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.waitForURL(/\/app\/onboarding\/connect$/);
  await page.getByRole("link", { name: /^(Skip for now|Continue to your dashboard)$/ }).click();
  await page.waitForURL(/\/app$/);
  const ids = () => (readData()[account.id].locations as { ids: string[] }).ids;
  const branch = ids().find((x) => x !== "main")!;
  // Some data in both locations.
  const d = readData();
  d[account.id].posts = [{ id: "pm", text: "Main post", kind: "STANDARD", status: "draft", warnings: [], createdAt: "" }];
  d[account.id][`loc:${branch}:posts`] = [{ id: "pb", text: "Branch post", kind: "STANDARD", status: "draft", warnings: [], createdAt: "" }];
  d[account.id][`loc:${branch}:reports`] = [];
  writeData(d);

  await page.goto("/app/locations");
  const card = page.locator(`[data-location="${branch}"]`);
  await card.getByText("Remove this location").click();
  await expect(card.getByTestId("remove-location")).toContainText("Nothing changes on Google");
  await card.locator(`#rm-${branch}`).fill("Zentrix Skin Clinic");
  await submit(page, card.getByRole("button", { name: "Remove Zentrix Patia Branch" }));
  await expect(card.getByRole("alert")).toContainText("Type the location name exactly as shown (Zentrix Patia Branch) to confirm.");
  expect(ids()).toContain(branch);

  await retype(card.locator(`#rm-${branch}`), "  zentrix patia   branch ");
  await submit(page, card.getByRole("button", { name: "Remove Zentrix Patia Branch" }));
  await page.waitForURL(/\/app\/locations\?removed=1$/);
  await expect(page.getByTestId("location-removed")).toBeVisible();
  await expect(page.locator("[data-location]")).toHaveCount(1);
  const after = readData()[account.id];
  expect(Object.keys(after).filter((k) => k.startsWith(`loc:${branch}:`))).toEqual([]);
  expect(after.business.name).toBe("Zentrix Skin Clinic");
  expect(after.posts[0].text).toBe("Main post");
  expect((after.locations as { active: string }).active).toBe("main");
  // One location left: no remove option.
  await expect(page.getByTestId("remove-location")).toHaveCount(0);
  await page.goto("/app");
  await expect(page.locator("main h1")).toHaveText("Zentrix Skin Clinic");
});

test("monthly report PDF in Hindi: the Unicode fonts are embedded and nothing is replaced by '?'", async ({ page, account }) => {
  await mockAI("named");
  await page.goto("/app/settings");
  await retype(page.locator("#f-name"), "सनराइज़ स्किन क्लिनिक");
  await submit(page, "Save changes");
  await expect(page.locator("main")).toContainText("Business details saved");
  await page.goto("/app/reports");
  await submit(page, "Create this month's report now");
  const report = page.locator("main ul[aria-label='Report history'] > li").first();
  await expect(report.getByLabel("Review requests")).toContainText("Not available: No review link was shared from this app this month.");
  const href = await report.getByRole("link", { name: "Download PDF" }).getAttribute("href");
  const res = await page.request.get(href!);
  expect(res.headers()["content-type"]).toBe("application/pdf");
  const body = await res.body();
  const pdf = body.toString("latin1");
  expect(pdf.startsWith("%PDF-1.4")).toBe(true);
  expect(pdf).toMatch(/\/BaseFont \/[A-Z]{6}\+NotoSansDevanagari-Bold/);
  expect(pdf).toMatch(/\/BaseFont \/[A-Z]{6}\+NotoSans-Regular/);
  expect(pdf).toContain("/ToUnicode");
  // Every character was drawn with a real glyph: none is glyph 0 (a missing character), and no Helvetica text is used.
  const glyphs = drawnGlyphs(body);
  expect(glyphs.length).toBeGreaterThan(200);
  expect(glyphs).not.toContain("0000");
  expect(pdf).not.toContain("/Helvetica");
  expect(pdf.length).toBeLessThan(150_000);
});

test.describe("scheduled post recovery", () => {
  test.use({ baseURL: GBP_URL });
  test.beforeEach(async () => {
    await gbpMode({ reset: true });
    await mockAI("named");
  });

  test("Google kept the post but its answer was lost: the retry finds it on Google instead of posting it twice", async ({ page, account }) => {
    await setGoogleListing(page, "ChIJtestPlace123");
    await connectGoogle(page);
    await expect(page.getByTestId("gbp-status")).toHaveText("Connected");
    const at = new Date(Date.now() + 3 * 24 * HOUR);
    at.setSeconds(0, 0);
    const text = "Free skin check camp, Saturday 10 am.";
    await page.goto("/app/posts");
    await page.locator("#p-text").fill(text);
    await page.locator("#f-scheduledFor").fill(localInput(at));
    await submit(page, "Save as draft");
    const card = page.locator("main section[aria-labelledby=drafts] ul > li").filter({ hasText: text });
    await submit(page, card.getByRole("button", { name: "Approve" }));

    await gbpMode({ loseAnswer: "1" });
    await runJobs(page, new Date(at.getTime() + 60_000));
    const posts = async () => (await gbpCalls()).posts.filter((p) => p.summary === text);
    expect(await posts()).toHaveLength(1); // Google has it
    expect(account.data().posts[0].status).toBe("approved"); // but the app was never told, so it is not marked posted
    await page.reload();
    await expect(card.getByTestId("schedule-status")).toHaveAttribute("data-job-status", "queued");

    await runJobs(page, new Date(at.getTime() + 7 * 60_000));
    expect(await posts()).toHaveLength(1); // not posted twice
    const calls = (await gbpCalls()).calls;
    expect(calls.filter((c) => c.method === "POST" && c.path.endsWith("/localPosts"))).toHaveLength(1);
    expect(calls.some((c) => c.method === "GET" && c.path.endsWith("/localPosts"))).toBe(true);
    const saved = account.data().posts[0];
    expect(saved.status).toBe("posted");
    expect(saved.googleName).toBe((await posts())[0].name);
    await page.reload();
    await expect(card.getByTestId("schedule-status")).toContainText("Published by the schedule.");
  });
});

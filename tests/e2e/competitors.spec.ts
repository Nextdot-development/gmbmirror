import { aiCalls, MOCK, checkKeywords, expect, mockAI, PLACE, placesMode, readData, setGoogleListing, sideways, submit, test, writeData } from "./support/fixtures";

// Keyword competitor research: Claude's suggestions, the position in each search, who is shown, and the plan.
// Google Places is the test server's stand-in; Claude is the mock.

test.beforeEach(async () => { await placesMode({ reset: true }); await mockAI("named"); });

test("from suggestions to a plan: keywords chosen, positions counted, businesses shown but never saved", async ({ page, account }, info) => {
  await setGoogleListing(page, PLACE.hospital);
  await page.goto("/app/competitors");
  await expect(page.getByRole("button", { name: "Check my rankings" })).toBeDisabled();
  await submit(page, "Find my keywords");
  await expect(page.locator("main")).toContainText("Mock Claude: a multi-speciality hospital with a heart department.");
  // Repeats and cure claims are left out, each suggestion says why, and the first five are ticked.
  await expect(page.getByRole("button", { name: "miracle cure hospital" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "multi speciality hospitals", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "hospital", exact: true })).toContainText("Something you offer.");
  await expect(page.getByText("5 of 8 chosen")).toBeVisible();
  expect(account.data().business.keywords ?? []).toEqual([]);
  for (const off of ["multi speciality hospital", "best hospital", "spine surgeon"]) await page.getByRole("button", { name: off, exact: true }).click();
  await page.getByRole("button", { name: "Check my rankings" }).click();

  await expect(page.getByRole("heading", { name: "Mock Claude: strong as a hospital, unseen as a specialist" })).toBeVisible();
  await expect(page.getByTestId("keyword-tally")).toHaveText(/Keywords checked2Top 31Position 4 to 100Outside top 101/);
  const cards = page.getByTestId("keyword-card"), heart = cards.nth(1);
  await expect(cards).toHaveCount(2);
  await expect(cards.first()).toContainText("Position 3");
  await expect(heart).toContainText("Not found in the 10 results Google returned");
  await heart.locator("summary").click();
  await expect(heart).toContainText("Mock step for heart specialist");
  await expect(heart).toContainText("Heart consultation");
  // A promise in Claude's answer never reaches the page.
  const action = page.getByTestId("plan-action");
  await expect(action).toHaveCount(1); // the promise, the ranking claim and the one without evidence are left out
  await expect(action).toContainText("heart specialist");
  await expect(action).toContainText("Not in the 10 results Google returned for “heart specialist”.");

  await expect(cards.first()).toContainText("2 businesses are above you: Hosp competitor 1, Hosp competitor 2.");
  await expect(heart).toContainText("First are Clinic competitor 1"); // another keyword, other businesses
  await expect(heart).toContainText("Google shows too little about them to compare.");
  // Who is shown: at once after a check, with the owner marked.
  await cards.first().locator("summary").click();
  await cards.first().getByRole("button", { name: "See the top 10" }).click();
  const top = page.getByRole("list", { name: "Top 10 for hospital in Bhubaneswar" });
  await expect(top.locator("li")).toHaveCount(10);
  await expect(top.locator("li").nth(2)).toContainText("Sunrise Multi-speciality HospitalYou");

  await page.screenshot({ path: info.outputPath("desktop.png"), fullPage: true });

  // Saved: keywords, positions, counts and the plan. Never the other businesses.
  const d = account.data();
  expect(d.business.keywords).toEqual(["hospital", "heart specialist"]);
  expect(d.places.competitors[0].keywords.map((k: { position: number | null }) => k.position)).toEqual([3, null]);
  expect(JSON.stringify(d.places)).not.toMatch(/Hosp competitor|Clinic competitor|x\.example/);
  const plan = (await aiCalls()).find((c) => c.system.startsWith("You advise a small business owner"))!;
  expect(plan.user).not.toMatch(/competitor \d/);

  // After a reload the plan is still there, and the businesses are read again only when asked for.
  await page.reload();
  await expect(page.getByRole("heading", { name: "Do this first" })).toBeVisible();
  await cards.nth(1).locator("summary").click();
  await submit(page, cards.nth(1).getByRole("button", { name: "See the top 10" }));
  await expect(page.getByRole("list", { name: "Top 10 for heart specialist in Bhubaneswar" }).locator("li")).toHaveCount(11);
});

test("Claude failing or answering badly never blocks the rankings", async ({ page, account }) => {
  await setGoogleListing(page, PLACE.hospital);
  await mockAI("keywords-bad");
  await page.goto("/app/competitors");
  await submit(page, "Find my keywords");
  await expect(page.locator("main").getByRole("alert")).toBeVisible();
  await mockAI("plan-bad");
  await checkKeywords(page, ["hospital"]);
  await expect(page.getByRole("heading", { name: "You are in the top 10 for 1 of 1 searches" })).toBeVisible();
  await expect(page.locator("main")).toContainText("did not pass our checks");
  await mockAI("named");
  await submit(page, "Write my plan");
  await expect(page.getByRole("heading", { name: "Do this first" })).toBeVisible();
  expect(account.data().places.competitors[0].plan.actions).toHaveLength(1);
});

test("keywords can be changed later, and a removed one leaves the page", async ({ page, account }) => {
  await setGoogleListing(page, PLACE.hospital);
  await checkKeywords(page, ["hospital", "spine surgeon"]);
  await page.getByRole("button", { name: "Change keywords" }).click();
  await page.getByRole("button", { name: "spine surgeon", exact: true }).click();
  await page.getByRole("button", { name: "Check my rankings" }).click();
  await expect(page.getByTestId("keyword-card")).toHaveCount(1);
  expect(account.data().business.keywords).toEqual(["hospital"]);
});

test("without a Google listing the page says what to do first", async ({ page, account }) => {
  await page.goto("/app/competitors");
  await expect(page.locator("main").getByRole("link", { name: /add your Google Place ID/ })).toBeVisible();
  expect(account.data().business.keywords ?? []).toEqual([]);
});

test("a failed search is never shown as a poor position, and few results are said to be few", async ({ page, account }) => {
  await setGoogleListing(page, PLACE.hospital);
  await page.goto("/app/competitors");
  for (const k of ["hospital", "outage clinic", "rare surgery"]) {
    await expect(async () => {
      await page.getByLabel("Add your own").fill(k);
      await page.getByRole("button", { name: "Add", exact: true }).click({ timeout: 1000 });
    }).toPass();
  }
  await page.getByRole("button", { name: "Check my rankings" }).click();
  for (const round of ["live", "after a reload"]) {
    await expect(page.getByTestId("incomplete"), round).toContainText("Google did not answer for 1 of 3 keywords");
    await expect(page.getByTestId("keyword-failed")).toContainText("Search failed. This says nothing about your position.");
    await expect(page.getByTestId("keyword-tally")).toHaveText(/Keywords checked2Top 31Position 4 to 100Outside top 101/);
    await expect(page.getByTestId("keyword-card").nth(1)).toContainText("Not found in the 2 results Google returned");
    if (round === "live") { await expect(page.getByRole("heading", { name: "Do this first" })).toBeVisible(); await page.reload(); }
  }
  expect(account.data().places.competitors[0].failed).toEqual(["outage clinic"]);
});

test("the top 10 is paid for once: reopening it, or coming back to the page, asks Google nothing new", async ({ page, account }) => {
  expect(account.id).toBeTruthy();
  await setGoogleListing(page, PLACE.hospital);
  await checkKeywords(page, ["hospital"]);
  const paid = async (): Promise<string[]> => (await fetch(`${MOCK}/places-keywords`)).json();
  const card = page.getByTestId("keyword-card"), list = page.getByRole("list", { name: "Top 10 for hospital in Bhubaneswar" });
  expect(await paid()).toEqual(["hospital in Bhubaneswar"]);
  await card.locator("summary").click();
  for (let i = 0; i < 2; i++) {
    await card.getByRole("button", { name: "See the top 10" }).click();
    await expect(list).toBeVisible();
    await expect(card.getByTestId("read-at")).toContainText(/List read from Google at \d+:\d\d/);
    await card.getByRole("button", { name: "Hide the top 10" }).click();
  }
  await page.getByRole("link", { name: "Reports", exact: true }).click();
  await expect(page.locator("main h1")).toHaveText("Monthly reports");
  await page.getByRole("link", { name: "Competitors", exact: true }).click();
  await card.locator("summary").click();
  await card.getByRole("button", { name: "See the top 10" }).click();
  await expect(list).toBeVisible();
  expect(await paid()).toHaveLength(1);
  // Nothing of it is written to the browser's storage, so a reload has to ask again, and says so first.
  expect(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).not.toContain("competitor");
  await page.reload();
  await card.locator("summary").click();
  await expect(card).toContainText("uses 1 of your daily searches");
  expect(await paid()).toHaveLength(1);
  await submit(page, card.getByRole("button", { name: "See the top 10" }));
  await expect(list).toBeVisible();
  expect(await paid()).toHaveLength(2);
});

test("no API key or prompt reaches the browser, in pages, scripts or answers", async ({ page, account }) => {
  expect(account.id).toBeTruthy();
  const bodies: Promise<string>[] = [];
  page.on("response", (r) => { if (r.url().includes("localhost")) bodies.push(r.text().catch(() => "")); });
  await setGoogleListing(page, PLACE.hospital);
  await mockAI("500");
  await page.goto("/app/competitors");
  await submit(page, "Find my keywords");
  await expect(page.locator("main").getByRole("alert")).toContainText("Claude is having problems");
  await mockAI("named");
  await submit(page, "Find my keywords");
  await page.getByRole("button", { name: "Check my rankings" }).click();
  await expect(page.getByRole("heading", { name: "Do this first" })).toBeVisible();
  const all = (await Promise.all(bodies)).join("\n");
  expect(all.length).toBeGreaterThan(50_000);
  for (const secret of ["e2e-test-key", "e2e-places-key", "e2e-fake-client-secret", "e2e-cron-secret", "You choose the Google searches", "You advise a small business owner"]) expect(all.includes(secret), secret).toBe(false);
});

test("Google's limit reached: says so and saves no result", async ({ page, account }) => {
  await setGoogleListing(page, PLACE.hospital);
  await page.goto("/app/competitors");
  await expect(async () => {
    await page.getByLabel("Add your own").fill("quota clinic");
    await page.getByRole("button", { name: "Add", exact: true }).click({ timeout: 1000 });
  }).toPass();
  await page.getByRole("button", { name: "Check my rankings" }).click();
  await expect(page.locator("main").getByRole("alert")).toBeVisible();
  await expect(page.getByTestId("keyword-card")).toHaveCount(0);
  expect(account.data().places?.competitors ?? []).toEqual([]);
  await page.waitForTimeout(1500); // the app pauses Google requests for everyone after a quota answer (1 second here)
});

test("a page left open after switching to another business never changes that business", async ({ page, account }) => {
  await setGoogleListing(page, PLACE.hospital);
  await checkKeywords(page, ["hospital"]);
  const d = readData(), mine = d[account.id];
  mine.locations = { ids: ["main", "second1"], active: "second1" };
  mine["loc:second1:business"] = { ...mine.business, name: "Second Clinic", placeId: PLACE.salon, keywords: ["second keyword"] };
  writeData(d);
  await page.getByRole("button", { name: "Check again" }).click();
  await expect(page.locator("main").getByRole("alert")).toContainText("You switched to another business");
  expect(account.data()["loc:second1:business"].keywords).toEqual(["second keyword"]);
  expect(account.data()["loc:second1:places"]).toBeUndefined();
  await page.goto("/app/competitors");
  await expect(page.getByTestId("keyword-card")).toHaveCount(0); // the first business's results stay with it
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  test("suggestions, results and the list of businesses fit the screen", async ({ page, account }, info) => {
    await setGoogleListing(page, PLACE.hospital);
    await page.goto("/app/competitors");
    await submit(page, "Find my keywords");
    await expect(page.getByText("5 of 8 chosen")).toBeVisible();
    expect(await sideways(page)).toBeLessThanOrEqual(0);
    await page.screenshot({ path: info.outputPath("pick.png"), fullPage: true });
    await page.getByRole("button", { name: "Check my rankings" }).click();
    await expect(page.getByRole("heading", { name: "Do this first" })).toBeVisible();
    await page.getByTestId("keyword-card").nth(3).locator("summary").click();
    await page.getByRole("button", { name: "See the top 10" }).click();
    expect(await sideways(page)).toBeLessThanOrEqual(0);
    await page.screenshot({ path: info.outputPath("results.png"), fullPage: true });
    expect(account.data().business.keywords).toHaveLength(5);
  });
});

import { aiCalls, checkKeywords, expect, mockAI, PLACE, placesMode, setGoogleListing, sideways, submit, test } from "./support/fixtures";

// Keyword competitor research: Claude's suggestions, the position in each search, who is shown, and the plan.
// Google Places is the test server's stand-in; Claude is the mock.

test.beforeEach(async () => { await placesMode({ reset: true }); await mockAI("named"); });

test("from suggestions to a plan: keywords chosen, positions counted, businesses shown but never saved", async ({ page, account }, info) => {
  await setGoogleListing(page, PLACE.hospital);
  await page.goto("/app/competitors");
  await expect(page.getByRole("button", { name: "Check my rankings" })).toBeDisabled();
  await submit(page, "Find my keywords");
  await expect(page.locator("main")).toContainText("Mock Claude: a multi-speciality hospital with a heart department.");
  // Wording medical advertising rules do not allow is left out; the first five are ticked.
  await expect(page.getByRole("button", { name: "best hospital" })).toHaveCount(0);
  await expect(page.getByText("5 of 8 chosen")).toBeVisible();
  expect(account.data().business.keywords ?? []).toEqual([]);
  for (const off of ["multi speciality hospital", "spine surgeon", "Children hospital"]) await page.getByRole("button", { name: off, exact: true }).click();
  await page.getByRole("button", { name: "Check my rankings" }).click();

  await expect(page.getByRole("heading", { name: "Mock Claude: strong as a hospital, unseen as a specialist" })).toBeVisible();
  await expect(page.getByTestId("keyword-tally")).toHaveText(/1\s*Top 3|Top 3\s*1/);
  const cards = page.getByTestId("keyword-card"), heart = cards.nth(1);
  await expect(cards).toHaveCount(2);
  await expect(cards.first()).toContainText("Position 3");
  await expect(heart).toContainText("Not found");
  await expect(heart).toContainText("Mock step for heart specialist");
  await expect(heart).toContainText("Heart consultation");
  // A promise in Claude's answer never reaches the page.
  await expect(page.locator("main")).not.toContainText("Promise results");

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
  expect(account.data().places.competitors[0].plan.actions).toHaveLength(2);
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
    await page.getByRole("button", { name: "See the top 10" }).first().click();
    expect(await sideways(page)).toBeLessThanOrEqual(0);
    await page.screenshot({ path: info.outputPath("results.png"), fullPage: true });
    expect(account.data().business.keywords).toHaveLength(5);
  });
});

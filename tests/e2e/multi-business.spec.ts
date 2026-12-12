import type { Page } from "@playwright/test";
import { connectGoogle, expect, GBP_URL, gbpCalls, gbpMode, localInput, runJobs, setGoogleListing, submit, test } from "./support/fixtures";

// One Google sign-in, every Business Profile account and location it manages: import several at once, switch between
// them from the sidebar, refresh access, and never publish to a location the sign-in lost or a job was not made for.
// The Business Profile stand-in lists accounts/100 "Zentrix Group" (location group: 1001, 1002, then 1003 on a second
// page) and accounts/200 "Owner (personal)" (1001 again, and 2001 Glow Salon), with accounts paged too.

test.use({ baseURL: GBP_URL });
test.beforeEach(async () => gbpMode({ reset: true }));

const HOUR = 60 * 60_000;
const switcher = (page: Page) => page.getByTestId("location-switcher");
const choice = (page: Page, name: string) => switcher(page).locator("button[data-loc]").filter({ has: page.locator("span.body-5", { hasText: new RegExp(`^${name}$`) }) });

async function switchTo(page: Page, name: string) {
  await switcher(page).locator("summary").click();
  await submit(page, choice(page, name));
  await page.waitForURL(/\/app$/);
  await expect(page.locator("main h1")).toHaveText(name);
}

async function connected(page: Page) {
  await setGoogleListing(page, "ChIJtestPlace123");
  await connectGoogle(page);
}

test("one location: the sidebar shows it as the current business, with its Google status", async ({ page, account }) => {
  expect(account.id).toBeTruthy();
  await connected(page);
  await page.goto("/app");
  const current = switcher(page).getByTestId("current-business");
  await expect(current).toContainText("Zentrix Skin Clinic");
  await expect(current).toContainText("Google connected");
  await expect(switcher(page).locator("summary")).toHaveCount(0); // nothing to choose from
});

test("several accounts and locations: added at once, grouped by account in the switcher, each with its own Google binding and data", async ({ page, account }) => {
  await connected(page);
  await page.goto("/app/locations");
  const add = page.getByTestId("add-google-locations");
  // Every page of accounts and locations, the duplicate (1001 in two accounts) once, the one already added left out.
  await expect(add.locator('input[name="location"]')).toHaveCount(3);
  await expect(add.getByRole("group", { name: "Zentrix Group · Location group" })).toContainText("Zentrix Skin Clinic, Patia");
  await expect(add.getByRole("group", { name: "Zentrix Group · Location group" })).toContainText("Zentrix Hair Studio");
  await expect(add.getByRole("group", { name: "Owner (personal) · Personal" })).toContainText("Glow Salon");
  await add.getByLabel("Select all").check();
  await submit(page, "Add 3 locations");
  await page.waitForURL(/\/app\/locations\?added=3$/);
  await expect(page.getByTestId("locations-added")).toContainText("3 locations were added.");

  const d = account.data();
  expect(d.locations.ids).toHaveLength(4);
  expect(d.locations.active).toBe("main"); // adding several does not change what the dashboard shows
  const bindings = d.locations.ids.slice(1).map((id: string) => d[`loc:${id}:google`]);
  expect(bindings.map((g: { accountName: string; locationName: string }) => `${g.accountName}/${g.locationName}`).sort())
    .toEqual(["accounts/100/locations/1002", "accounts/100/locations/1003", "accounts/200/locations/2001"]);
  expect(bindings.find((g: { locationName: string }) => g.locationName === "locations/2001")).toMatchObject({ accountTitle: "Owner (personal)", accountType: "PERSONAL", access: { state: "ok" } });
  expect(JSON.stringify(await page.content())).not.toContain("rt-e2e"); // no token reaches the page

  // The switcher groups them by account and shows each one's Google status.
  await page.goto("/app");
  await switcher(page).locator("summary").click();
  await expect(switcher(page).getByRole("group", { name: "Owner (personal) · Personal" })).toContainText("Glow Salon");
  await expect(choice(page, "Glow Salon")).toContainText("Google connected");
  await page.keyboard.press("Escape");

  // Switching changes everything the dashboard reads: Glow Salon's reviews come from its own account and location.
  await switchTo(page, "Glow Salon");
  await page.goto("/app/reviews");
  await expect.poll(async () => (await gbpCalls()).calls.some((c) => c.path === "/v4/v4/accounts/200/locations/2001/reviews")).toBe(true);
  await page.goto("/app/posts");
  await page.locator("#p-text").fill("Glow Salon festive offer.");
  await submit(page, "Save as draft");
  await switchTo(page, "Zentrix Hair Studio");
  await page.goto("/app/posts");
  await expect(page.locator("main")).not.toContainText("Glow Salon festive offer.");
  await expect(page.locator("main")).toContainText("No posts yet");
});

test("the browser cannot add a location the Google sign-in does not manage", async ({ page, account }) => {
  await connected(page);
  await page.goto("/app/locations");
  const add = page.getByTestId("add-google-locations");
  // A forged choice next to a real one: the server checks every id against Google's list and refuses the request.
  await add.evaluate((form) => form.insertAdjacentHTML("beforeend", '<input type="hidden" name="location" value="locations/9999">'));
  await add.getByRole("checkbox", { name: /Patia/ }).check();
  await submit(page, "Add this location");
  await expect(add.getByRole("alert")).toContainText("A chosen location is not on your connected Google account");
  expect(account.data().locations?.ids ?? ["main"]).toHaveLength(1);
});

test("refresh businesses: a location Google stops listing is marked, nothing is published there, and nothing else is chosen", async ({ page, account }) => {
  await connected(page);
  await page.goto("/app/locations");
  await page.getByTestId("add-google-locations").getByRole("checkbox", { name: /Patia/ }).check();
  await submit(page, "Add this location");
  await page.waitForURL(/\/app\?added=1$/);
  const patia = account.data().locations.ids[1];

  await gbpMode({ hide: "locations/1002" });
  await page.goto("/app/locations");
  await submit(page, "Refresh businesses");
  await expect(page.getByTestId("refresh-result")).toContainText("1 location is no longer accessible");
  const row = page.locator(`[data-location="${patia}"]`);
  await expect(row).toContainText("Google: Location no longer accessible");
  expect(account.data()[`loc:${patia}:google`]).toMatchObject({ locationName: "locations/1002", access: { state: "lost" } });
  await expect(page.locator('[data-location="main"]')).toContainText("Google: Connected");

  // Patia is still the location shown; it says what happened, and publishing is off.
  await page.goto("/app");
  await expect(page.locator("main h1")).toHaveText("Zentrix Skin Clinic, Patia");
  await expect(page.locator("header .badge")).toHaveText("Google: location no longer accessible");
  await page.goto("/app/google-profile");
  await expect(page.getByTestId("location-lost")).toContainText("no other location was chosen in its place");
  await page.goto("/app/posts");
  await page.locator("#p-text").fill("Patia weekend timings.");
  await submit(page, "Save as draft");
  const card = page.locator("main section[aria-labelledby=drafts] ul > li").filter({ hasText: "Patia weekend timings." });
  await submit(page, card.getByRole("button", { name: "Approve" }));
  await expect(card.getByRole("button", { name: "Publish to Google" })).toBeDisabled();

  // Access back on Google: the next refresh clears it.
  await gbpMode({ hide: "" });
  await page.goto("/app/locations");
  await submit(page, "Refresh businesses");
  await expect(page.getByTestId("refresh-result")).toContainText("Every connected location is still accessible.");
  expect(account.data()[`loc:${patia}:google`].access.state).toBe("ok");
});

test("before publishing, access to the target location is checked; a refused location is marked and nothing is posted", async ({ page, account }) => {
  await connected(page);
  await page.goto("/app/posts");
  await page.locator("#p-text").fill("Saheed Nagar camp on Sunday.");
  await submit(page, "Save as draft");
  const card = page.locator("main section[aria-labelledby=drafts] ul > li").filter({ hasText: "Saheed Nagar camp on Sunday." });
  await submit(page, card.getByRole("button", { name: "Approve" }));
  await gbpMode({ hide: "locations/1001" });
  await submit(page, card.getByRole("button", { name: "Publish to Google" }));
  await expect(card.getByRole("alert")).toContainText("Your Google account can no longer manage this business location, so nothing was published.");
  expect((await gbpCalls()).calls.filter((c) => c.method === "POST" && c.path.endsWith("/localPosts"))).toHaveLength(0);
  expect(account.data().google.access.state).toBe("lost");
});

test("a scheduled post keeps its Google target: re-linking the business to another location never redirects it", async ({ page, account }) => {
  await connected(page);
  const at = new Date(Date.now() + 2 * 24 * HOUR);
  at.setSeconds(0, 0);
  await page.goto("/app/posts");
  await page.locator("#p-text").fill("Saheed Nagar anniversary offer.");
  await page.locator("#f-scheduledFor").fill(localInput(at));
  await submit(page, "Save as draft");
  const card = page.locator("main section[aria-labelledby=drafts] ul > li").filter({ hasText: "Saheed Nagar anniversary offer." });
  await submit(page, card.getByRole("button", { name: "Approve" }));
  await expect(card.getByTestId("schedule-status")).toHaveAttribute("data-job-status", "queued");

  // Switching the dashboard to another business does not touch the job either way; re-linking this one does not move it.
  await page.goto("/app/google-profile?change=1");
  await page.getByRole("radio", { name: /Zentrix Skin Clinic, Patia/ }).check();
  await submit(page, "Use this location");
  await expect.poll(() => account.data().google.locationName).toBe("locations/1002");

  await runJobs(page, new Date(at.getTime() + 60_000));
  await page.goto("/app/posts");
  await expect(card.getByTestId("schedule-status")).toContainText("scheduled for a different Google location");
  expect((await gbpCalls()).calls.filter((c) => c.method === "POST" && c.path.endsWith("/localPosts"))).toHaveLength(0);
  expect(account.data().posts[0].status).not.toBe("posted");
});

test("a Google account that manages no Business Profile locations gets a clear empty state", async ({ page, account }) => {
  expect(account.id).toBeTruthy();
  await gbpMode({ noAccounts: "1" });
  await connectGoogle(page);
  await page.goto("/app/google-profile");
  await expect(page.locator("main")).toContainText("No business locations were found on this Google account.");
  await page.goto("/app/locations");
  await expect(page.getByTestId("no-google")).toBeVisible();
});

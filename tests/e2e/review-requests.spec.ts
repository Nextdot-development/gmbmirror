import type { BrowserContext, Page, Request } from "@playwright/test";
import { connectGoogle, DATA_DIR, expect, GBP_URL, gbpMode, readData, retype, setGoogleListing, sideways, submit, test } from "./support/fixtures";
import fs from "node:fs";
import path from "node:path";

// Review Requests: one customer at a time, from the business's own WhatsApp. WhatsApp and Google are answered locally.

// A name and number no other test uses: the privacy test searches the whole test store for them.
const NAME = "Ashalata Quizworth", PHONE = "93127 48560";
const CLICK = { "user-agent": "Mozilla/5.0 (Linux; Android 14) Chrome/120 Mobile" };

async function stubs(context: BrowserContext) {
  await context.route(/^https:\/\/(wa\.me|api\.whatsapp\.com)\//, (r) => r.fulfill({ body: "WhatsApp (stubbed in tests)" }));
}
const form = (page: Page) => page.getByTestId("review-request-form");
async function fill(page: Page, name = NAME, phone = PHONE, consent = true) {
  await page.locator("#rr-name").fill(name);
  await page.locator("#rr-phone").fill(phone);
  if (consent) await form(page).getByRole("checkbox").check();
  // The tracked link arrives a moment after the form is first used.
  await expect(page.getByTestId("message-preview")).toContainText(/\/r\/[A-Za-z0-9]{12}/);
}
/** Presses the button and returns the WhatsApp address that opened. */
async function openWhatsApp(page: Page, button = "Open WhatsApp") {
  const [tab] = await Promise.all([page.context().waitForEvent("page"), page.getByRole("button", { name: button, exact: true }).click()]);
  await tab.waitForLoadState();
  const url = new URL(tab.url());
  await tab.close();
  return { url, text: url.searchParams.get("text")!, code: url.searchParams.get("text")!.match(/\/r\/([A-Za-z0-9]{12})/)?.[1] };
}
const back = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event("focus")));
const list = (page: Page) => page.getByRole("list", { name: "Today's list" });
const stored = (page: Page) => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("gmbmirror:review-requests:")));

test.beforeEach(async ({ page, context, account }) => {
  expect(account.id).toBeTruthy();
  await stubs(context);
  await setGoogleListing(page, "ChIJtestPlace123");
  await page.goto("/app/review-requests");
});

test("the whole flow: consent, WhatsApp opens with the message, the list, a click, counts, duplicate, remove", async ({ page, account }) => {
  await expect(page.getByTestId("empty-list")).toContainText("Nobody yet today");
  const box = form(page).getByRole("checkbox");
  await expect(box).not.toBeChecked();

  // Nothing opens without a name, a valid number and consent.
  await page.getByRole("button", { name: "Open WhatsApp" }).click();
  for (const e of ["Enter the patient's name.", "Enter a 10-digit Indian mobile number", "Ask the patient first, then tick this box."]) await expect(form(page)).toContainText(e);
  await expect(form(page)).toContainText("Do not message anyone who said no");
  await fill(page, NAME, PHONE, false);
  await page.getByRole("button", { name: "Open WhatsApp" }).click();
  await expect(form(page)).toContainText("Ask the patient first");
  expect(page.context().pages()).toHaveLength(1);
  await box.check();
  const preview = (await page.getByTestId("message-preview").textContent())!.trim();

  const { url, text, code } = await openWhatsApp(page);
  expect(url.origin + url.pathname).toBe("https://wa.me/919312748560");
  expect(text).toBe(preview);
  expect(text).toContain(`Hello ${NAME}, thank you for visiting Zentrix Skin Clinic.`);
  expect(code).toBeTruthy();

  // The form is empty again and consent must be given afresh.
  await expect(page.locator("#rr-name")).toHaveValue("");
  await expect(page.locator("#rr-phone")).toHaveValue("");
  await expect(box).not.toBeChecked();
  const item = list(page).getByRole("listitem");
  await expect(item).toContainText(NAME);
  await expect(item).toContainText("•••••• 8560");
  await expect(item).not.toContainText("93127");
  await expect(item).toContainText("WhatsApp Opened");
  await expect(page.locator("main")).not.toContainText(/\b(Delivered)\b/);
  await expect(page.getByTestId("review-counts")).toContainText(/Requests initiated1/);

  // WhatsApp's own link preview is not a click; the customer opening it is, and goes to Google.
  const preview_ = await page.request.get(`/r/${code}`, { maxRedirects: 0, headers: { "user-agent": "WhatsApp/2.24.1 A" } });
  expect(preview_.status()).toBe(302);
  await back(page);
  await expect(item).toContainText("WhatsApp Opened");
  const click = await page.request.get(`/r/${code}`, { maxRedirects: 0, headers: CLICK });
  expect(click.headers().location).toBe("https://search.google.com/local/writereview?placeid=ChIJtestPlace123");
  await back(page);
  await expect(item).toContainText("Link Clicked");
  await expect(page.getByTestId("review-counts")).toContainText(/Review-link clicks1/);
  await page.reload();
  await expect(item).toContainText("Link Clicked");
  expect(Object.values(account.data().share_events)[0]).toMatchObject({ whatsapp_opened: 1 });

  // The same number, written differently: a warning first, then only on purpose, with a new code.
  await fill(page, "Someone Else", "+91-9312748560");
  await page.getByRole("button", { name: "Open WhatsApp", exact: true }).click();
  await expect(form(page).getByRole("alert")).toContainText("already on today's list");
  await expect(item).toHaveCount(1);
  expect((await openWhatsApp(page, "Open WhatsApp anyway")).code).not.toBe(code);
  await expect(item).toHaveCount(2);
  await page.getByRole("button", { name: "Remove Someone Else" }).click();
  await expect(item).toHaveCount(1);
  expect(await sideways(page)).toBeLessThanOrEqual(1);
});

test("privacy: the customer's name and number never reach our server, its storage or its logs", async ({ page, context, account }) => {
  // Everything the browser sends to any address except WhatsApp itself, from every tab.
  const sent: string[] = [];
  const own: string[] = [];
  context.on("request", (r: Request) => {
    if (/^https:\/\/wa\.me\//.test(r.url())) return;
    if (r.method() === "POST") own.push(r.url());
    sent.push([r.method(), r.url(), JSON.stringify(r.headers()), r.postData() ?? ""].join("\n"));
  });
  await page.reload();
  await fill(page);
  const { code, url } = await openWhatsApp(page);
  await expect(page.getByTestId("review-counts")).toContainText(/Requests initiated1/);
  await page.getByRole("button", { name: `Copy message for ${NAME}` }).click();
  await page.request.get(`/r/${code}`, { maxRedirects: 0, headers: CLICK });
  await back(page);
  await expect(list(page)).toContainText("Link Clicked");
  // A repeat, an invalid number, other pages, a saved template, and log out, all with a list in the browser.
  await fill(page, NAME, PHONE);
  await page.getByRole("button", { name: "Open WhatsApp", exact: true }).click();
  await page.locator("#rr-phone").fill("93127485");
  await page.getByRole("button", { name: "Open WhatsApp", exact: true }).click();
  await page.getByText("Change the message").click();
  await submit(page, "Save message");
  await page.goto("/app");
  await page.goto("/app/review-requests");
  await expect(list(page)).toContainText(NAME);

  expect(own.length, "the test saw the server actions").toBeGreaterThan(2);
  const private_ = [/ashalata/i, /quizworth/i, /93127[\s+%20-]*48560/, /93127485/, /9193127/, /OTMxMjc0ODU2M/];
  const leaks = (s: string) => private_.filter((p) => p.test(s) || p.test(decodeURIComponent(s.replace(/%(?![0-9a-f]{2})/gi, "%25")))).map(String);
  expect(leaks(url.href).length, "the search does find them where they are expected: in the WhatsApp address").toBeGreaterThanOrEqual(3);
  for (const s of sent) expect(leaks(s), s.slice(0, 300)).toEqual([]);
  // Nothing on the server's disk either: the demo store holds codes and times only.
  for (const f of fs.readdirSync(DATA_DIR)) {
    const text = fs.readFileSync(path.join(DATA_DIR, f), "utf8");
    for (const p of private_.slice(0, 3)) expect(p.test(text), `${p} in ${f}`).toBe(false);
  }
  for (const r of readData()[account.id].review_requests) expect(Object.keys(r).every((k) => ["code", "createdAt", "openedAt", "clickedAt"].includes(k))).toBe(true);
});

test("privacy: before the page's code has loaded, the form cannot send anything", async ({ page, browser, baseURL }) => {
  const plain = await browser.newContext({ javaScriptEnabled: false, storageState: await page.context().storageState(), baseURL });
  const p = await plain.newPage();
  await p.goto("/app/review-requests");
  const html = await (await plain.request.get("/app/review-requests")).text();
  await plain.close();
  for (const id of ["rr-name", "rr-phone"]) {
    const input = html.match(new RegExp(`<input[^>]*id="${id}"[^>]*>`))![0];
    expect(input).not.toMatch(/\sname=/);
  }
});

test("the list is cleared on another day and on log out", async ({ page }) => {
  await fill(page);
  await openWhatsApp(page);
  await expect(list(page)).toContainText(NAME);
  const [key] = await stored(page);
  await page.evaluate((k) => localStorage.setItem(k, JSON.stringify({ ...JSON.parse(localStorage.getItem(k)!), date: "2026-01-01" })), key);
  // Any page of the app clears an old list, not only this one.
  await page.goto("/app");
  await expect.poll(() => stored(page)).toEqual([]);
  await page.goto("/app/review-requests");
  await expect(page.getByTestId("empty-list")).toBeVisible();

  await fill(page);
  await openWhatsApp(page);
  expect(await stored(page)).toHaveLength(1);
  await page.locator("button:visible", { hasText: /^Log out/ }).click();
  await page.waitForURL(/\/$/);
  expect(await stored(page)).toEqual([]);
});

test("the message: saved for the business, refused with an incentive or without the link, back to standard", async ({ page, account }) => {
  await page.getByText("Change the message").click();
  const text = page.locator("#rr-message"), editor = page.getByTestId("message-editor");
  await retype(text, "Get 10% off for a review: {link}");
  await submit(page, "Save message");
  await expect(editor).toContainText("Google does not allow anything in exchange for a review");
  await expect(text).toHaveValue("Get 10% off for a review: {link}");
  await retype(text, "Hi {customer}, {name} would value your honest view: {link}");
  await submit(page, "Save message");
  await expect(editor).toContainText("Message saved.");
  expect(account.data().business.reviewMessage).toBe("Hi {customer}, {name} would value your honest view: {link}");
  await page.locator("#rr-name").fill("Ravi");
  await expect(page.getByTestId("message-preview")).toContainText("Hi Ravi, Zentrix Skin Clinic would value your honest view:");
  await submit(page, "Use the standard message");
  await expect(page.getByTestId("message-preview")).toContainText("Hello Ravi, thank you for visiting");
  expect(account.data().business.reviewMessage).toBeUndefined();
});

test("no tracking available: the direct Google link is used and the request still works", async ({ page, consoleErrors }) => {
  await page.route("**/app/review-requests", (r) => (r.request().method() === "POST" ? r.abort() : r.fallback()));
  await page.locator("#rr-name").fill("Ravi");
  await page.locator("#rr-phone").fill("9123456789");
  await form(page).getByRole("checkbox").check();
  const { text, code } = await openWhatsApp(page);
  expect(code).toBeUndefined();
  expect(text).toContain("https://search.google.com/local/writereview?placeid=ChIJtestPlace123");
  await expect(list(page)).toContainText("WhatsApp Opened");
  // The requests this test blocked are the only errors.
  expect(consoleErrors.splice(0).filter((e) => !e.includes("ERR_FAILED"))).toEqual([]);
});

test("an unknown link shows a simple page", async ({ page, consoleErrors }) => {
  const r = await page.goto("/r/aaaaaaaaaaaa");
  expect(r?.status()).toBe(404);
  await expect(page.getByRole("heading")).toHaveText("This link no longer works");
  consoleErrors.splice(0);
});

test.describe("connected Google profile", () => {
  test.use({ baseURL: GBP_URL });
  test("uses Google's own review link and shows the change in Google reviews", async ({ page, account }) => {
    await gbpMode({ reset: true });
    await connectGoogle(page);
    await page.goto("/app/review-requests");
    await expect(page.locator("main")).toContainText("https://g.page/r/1001/review");
    await expect(page.getByTestId("review-counts")).toContainText("Shown once Google's total has been read on two days");
    expect(account.data().review_stats).toHaveLength(1);
  });
});

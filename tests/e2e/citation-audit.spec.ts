import { aiCalls, expect, GBP_URL, connectGoogle, mockAI, NOPLACES_URL, readData, setGoogleListing, sideways, submit, test, writeData } from "./support/fixtures";
import type { Page } from "@playwright/test";

// Citation Audit: the owner starts a search, sees suggestions, and only their answers count. Claude's web search is the
// local stand-in (made-up pages); nothing reaches a directory.
const rowOf = (page: Page, d: string) => page.getByTestId(`citation-${d}`);
async function open(page: Page) {
  await page.goto("/app/citation-audit");
  await page.locator("#cit-address").fill("Plot 12, Saheed Nagar, Bhubaneswar, 751007");
  await page.locator("#cit-phone").fill("+91 99999 00000");
}
const say = (page: Page, d: string, name: string) => submit(page, rowOf(page, d).getByRole("button", { name, exact: true }).first());

test("search, suggestions and answers: only confirmed listings count", async ({ page, account }, info) => {
  await mockAI("named");
  await open(page);
  await expect(page.getByRole("checkbox", { name: /Sulekha/ })).not.toBeChecked();
  await expect(page.getByRole("checkbox", { name: /Practo/ })).toBeChecked();
  await page.getByRole("button", { name: "Start Citation Audit" }).click();
  await expect(page.getByText("Search finished.")).toBeVisible();
  expect((await aiCalls()).length).toBe(3);

  const jd = rowOf(page, "justdial"), fb = rowOf(page, "facebook"), practo = rowOf(page, "practo");
  await expect(jd.getByTestId("outcome")).toHaveText("Couldn't Verify");
  await expect(jd.getByText("Waiting for you")).toBeVisible();
  await expect(jd.getByText("Not Shown").first()).toBeVisible();
  await expect(jd.getByRole("link").first()).toHaveAttribute("href", "https://www.justdial.com/Bhubaneswar/Zentrix-Skin-Clinic-Near-Park/0674PX_BZDET");
  await expect(practo.getByTestId("outcome")).toHaveText("Couldn't Verify");
  await expect(practo.getByRole("link")).toHaveCount(0); // the only result was on another site
  await expect(page.getByTestId("citation-score")).toHaveText("No score yet");
  await jd.getByText("1 other possible page").click();
  await expect(jd.getByText("Possible old listing")).toBeVisible();
  await page.screenshot({ path: info.outputPath("found.png"), fullPage: true });

  await say(page, "justdial", "This is my listing");
  await expect(jd.getByTestId("outcome")).toHaveText("Consistent");
  await expect(page.getByTestId("citation-score")).toHaveText("No score yet");
  await expect(fb.getByText("Shows 9999911111")).toBeVisible();
  await say(page, "facebook", "This is my listing");
  await expect(fb.getByTestId("outcome")).toHaveText("Inconsistent");
  await say(page, "practo", "I checked; this business is not listed");
  await expect(practo.getByTestId("outcome")).toHaveText("Not Found");
  await expect(page.getByTestId("citation-score")).toHaveText("50 / 100");
  await expect(page.getByTestId("citation-summary")).toContainText("3 of 4");
  expect(await sideways(page)).toBeLessThanOrEqual(0);

  // Kept after a reload, without any text from the pages.
  await page.reload();
  await expect(page.getByTestId("citation-score")).toHaveText("50 / 100");
  await expect(fb.getByText("Shows 9999911111")).toHaveCount(0);
  expect(JSON.stringify(account.data().citations)).not.toMatch(/Saheed|99999|751007/);
  await page.screenshot({ path: info.outputPath("confirmed.png"), fullPage: true });
  await say(page, "practo", "Change my answer");
  await expect(practo.getByTestId("outcome")).toHaveText("Couldn't Verify");
});

test("rejecting, pasting a link, a failed search and trying again", async ({ page, account }) => {
  expect(account.id).toBeTruthy();
  await mockAI("search-fail:facebook.com");
  await open(page);
  await page.getByRole("button", { name: "Start Citation Audit" }).click();
  await expect(page.getByText("Couldn't search Facebook this time.")).toBeVisible();
  const fb = rowOf(page, "facebook"), jd = rowOf(page, "justdial");
  await expect(fb.getByTestId("outcome")).toHaveText("Couldn't Verify");
  await expect(page.locator("#cit-address")).toHaveValue("Plot 12, Saheed Nagar, Bhubaneswar, 751007");

  await say(page, "justdial", "This is not my listing");
  await expect(jd.getByTestId("reason")).toContainText("different address");
  await say(page, "justdial", "This is not my listing");
  await expect(jd.getByTestId("reason")).toHaveText("None of the suggestions was yours.");

  await fb.getByRole("button", { name: "Paste my listing URL" }).click();
  await fb.locator("#cit-facebook-url").fill("https://example.com/me");
  await submit(page, fb.getByRole("button", { name: "Save my link" }));
  await expect(fb.getByRole("alert")).toContainText("Paste a Facebook link");
  await fb.locator("#cit-facebook-url").fill("https://www.facebook.com/zentrixskin/?ref=1");
  await submit(page, fb.getByRole("button", { name: "Save my link" }));
  await expect(fb.getByText("Confirmed by you")).toBeVisible();
  await expect(fb.getByTestId("outcome")).toHaveText("Couldn't Verify");
  await mockAI("named");
  await fb.getByRole("button", { name: "Check again" }).click();
  await expect(fb.getByTestId("outcome")).toHaveText("Inconsistent");
  expect((await aiCalls()).length).toBe(1);
});

test("owner check: optional, names the checked fields, can be changed, and the score says what it relies on", async ({ page, account }, info) => {
  expect(account.id).toBeTruthy();
  await mockAI("named");
  await open(page);
  const fb = rowOf(page, "facebook"), jd = rowOf(page, "justdial"), basis = page.getByTestId("citation-basis");
  await fb.getByRole("button", { name: "Paste my listing URL" }).click();
  await expect(fb.getByText("Have you checked that this listing")).toHaveCount(0);
  await fb.locator("#cit-facebook-url").fill("https://www.facebook.com/another.page");
  await submit(page, fb.getByRole("button", { name: "Save my link" }));
  await expect(fb.getByText("Have you checked that this listing displays your correct business information?")).toBeVisible();
  await expect(fb.getByTestId("basis")).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("question.png"), fullPage: true });

  await say(page, "facebook", "Phone checked and correct");
  await expect(fb.getByTestId("owner-check")).toContainText("You checked: phone. Not checked: address and website.");
  await expect(fb.getByTestId("outcome")).toHaveText("Couldn't Verify");
  await fb.getByRole("button", { name: "Change what I checked" }).click();
  await say(page, "facebook", "Address checked and correct");
  await expect(fb.getByTestId("outcome")).toHaveText("Consistent");
  await expect(fb.getByTestId("basis")).toHaveText("Owner verified");
  await expect(fb.getByText("Correct, checked by you")).toHaveCount(1);
  await expect(basis).toHaveText("1 of 1 result relies on owner verification, 0 on search evidence.");
  await expect(page.getByTestId("citation-score")).toHaveText("No score yet");
  expect((await aiCalls()).length).toBe(0);

  await page.getByRole("checkbox", { name: /Facebook/ }).uncheck();
  await page.getByRole("checkbox", { name: /Practo/ }).uncheck();
  await page.getByRole("button", { name: "Start Citation Audit" }).click();
  await expect(jd.getByText("Waiting for you")).toBeVisible();
  await say(page, "justdial", "This is my listing");
  await expect(jd.getByTestId("basis")).toHaveText("Evidence matched");
  await expect(page.getByTestId("citation-score")).toHaveText("100 / 100");
  await expect(basis).toHaveText("1 of 2 results rely on owner verification, 1 on search evidence.");
  expect(await sideways(page)).toBeLessThanOrEqual(0);

  await fb.getByRole("button", { name: "Change what I checked" }).click();
  await say(page, "facebook", "One or more details are incorrect");
  await expect(fb.getByTestId("outcome")).toHaveText("Inconsistent");
  await page.reload();
  await expect(page.getByTestId("citation-score")).toHaveText("50 / 100");
  await page.screenshot({ path: info.outputPath("checked.png"), fullPage: true });
  expect((await aiCalls()).length).toBe(1);
});

test("missing address, and a tab left open on another business", async ({ page, account }) => {
  await mockAI("named");
  await page.goto("/app/citation-audit");
  await page.locator("#cit-address").fill("Pune");
  await submit(page, "Start Citation Audit");
  await expect(page.getByText("Enter the full address with its PIN code.")).toBeVisible();
  await page.locator("#cit-address").fill("Plot 12, Saheed Nagar, Bhubaneswar, 751007");
  const d = readData();
  d[account.id].locations = { active: "b2", ids: ["main", "b2"] };
  d[account.id]["loc:b2:business"] = { ...d[account.id].business, name: "Second Business" };
  writeData(d);
  await submit(page, "Start Citation Audit");
  await expect(page.getByText("You switched to another business")).toBeVisible();
  expect((await aiCalls()).length).toBe(0);
  expect(readData()[account.id]["loc:b2:citations"]).toBeUndefined();
});

test.describe("search switched off", () => {
  test.use({ baseURL: NOPLACES_URL });
  test("no search is possible, and owners can still add links", async ({ page, account }) => {
    test.skip(!account.id);
    await page.goto("/app/citation-audit");
    await expect(page.getByRole("button", { name: "Start Citation Audit" })).toBeDisabled();
    await expect(page.getByText("Searching is switched off.")).toBeVisible();
    await say(page, "facebook", "I checked; this business is not listed");
    await expect(rowOf(page, "facebook").getByTestId("outcome")).toHaveText("Not Found");
  });
});

test.describe("with Google connected", () => {
  test.use({ baseURL: GBP_URL });
  test("the details come from the Google Business Profile", async ({ page, account }) => {
    expect(account.id).toBeTruthy();
    await setGoogleListing(page, "ChIJtestPlace123");
    await connectGoogle(page);
    await expect(page).toHaveURL(/connected=1$/);
    await page.goto("/app/citation-audit");
    await expect(page.getByText("From your Google Business Profile.")).toBeVisible();
    await expect(page.locator("#cit-address")).toHaveValue("Plot 12, Saheed Nagar, Bhubaneswar, 751007");
    await expect(page.locator("#cit-name")).toHaveValue("Zentrix Skin Clinic, Saheed Nagar");
  });
});

import fs from "node:fs";
import { expect, setGoogleListing, test } from "./support/fixtures";

// QR code download on the Review Requests page (WhatsApp requests: review-requests.spec.ts). Runs on desktop, tablet and phone sizes.

test.beforeEach(async ({ page, account }) => {
  await setGoogleListing(page, "ChIJtestPlace123");
  await page.goto("/app/review-requests");
});

test("QR code downloads as a 1000px-wide PNG", async ({ page }) => {
  const button = page.getByRole("button", { name: /Download QR/ });
  const [download] = await Promise.all([page.waitForEvent("download"), button.click()]);
  expect(download.suggestedFilename()).toMatch(/\.png$/);
  const buf = fs.readFileSync((await download.path())!);
  expect(buf.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  expect(buf.readUInt32BE(16)).toBe(1000);
  expect(buf.readUInt32BE(20)).toBeGreaterThan(1000);
  await expect(button).toBeEnabled();
});

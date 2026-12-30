import { expect, sideways, test } from "./support/fixtures";

// Phase 1 feature: mobile navigation hint. Plus no sideways scrolling on the app pages.
// Runs in the desktop, tablet and mobile projects (see playwright.config.ts).

const PAGES = ["/app", "/app/google-profile", "/app/local-visibility", "/app/competitors", "/app/citation-audit", "/app/reviews", "/app/review-requests", "/app/posts", "/app/ai-visibility", "/app/chatgpt-guide", "/app/settings"];

test("no sideways scroll and no duplicate element ids on the app pages", async ({ page, account }) => {
  const overflow: string[] = [];
  const duplicates: string[] = [];
  for (const path of PAGES) {
    await page.goto(path);
    const extra = await sideways(page);
    if (extra > 0) overflow.push(`${path} +${extra}px`);
    const ids = await page.locator("[id]").evaluateAll((els) => els.map((e) => e.id));
    for (const id of new Set(ids.filter((id, i) => ids.indexOf(id) !== i))) duplicates.push(`${path} #${id}`);
  }
  expect(overflow).toEqual([]);
  expect(duplicates).toEqual([]);
});

test("navigation hint: shown while items are off-screen, fades at the end, hidden on wide screens", async ({ page, account }) => {
  await page.goto("/app");
  const nav = page.locator('nav[aria-label="App"]');
  const hint = () =>
    nav.evaluate((n) => {
      const h = n.nextElementSibling as HTMLElement;
      return { cls: h.className, display: getComputedStyle(h).display, pointer: getComputedStyle(h).pointerEvents, more: n.scrollWidth - n.clientWidth - n.scrollLeft };
    });

  const first = await hint();
  if (page.viewportSize()!.width >= 768) {
    // Tablet and desktop (Tailwind md and up): the sidebar shows every item, so there is no hint.
    expect(first.display).toBe("none");
    return;
  }
  expect(first.display).not.toBe("none");
  expect(first.cls).toContain("opacity-100");
  expect(first.more).toBeGreaterThan(4);
  expect(first.pointer).toBe("none");

  await nav.evaluate((n) => (n.scrollLeft = n.scrollWidth));
  await expect.poll(async () => (await hint()).cls).toContain("opacity-0");
  await nav.evaluate((n) => (n.scrollLeft = 0));
  await expect.poll(async () => (await hint()).cls).toContain("opacity-100");
});

test("sidebar scrolls on its own when it is taller than the window; the page scrolls separately", async ({ page, account }) => {
  if (page.viewportSize()!.width < 768) return; // On phones the menu is a sideways strip above the page.
  await page.setViewportSize({ width: 1360, height: 560 });
  await page.goto("/app");
  const aside = page.locator("aside");
  const box = await aside.evaluate((a) => ({ scroll: a.scrollHeight, client: a.clientHeight, overflow: getComputedStyle(a).overflowY }));
  expect(box.overflow).toBe("auto");
  expect(box.scroll).toBeGreaterThan(box.client); // the menu is taller than a 560px window

  // Wheel over the sidebar moves the sidebar, not the page.
  const a = (await aside.boundingBox())!;
  await page.mouse.move(a.x + a.width / 2, a.y + 300);
  await page.mouse.wheel(0, 2000);
  await expect.poll(() => aside.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await expect(page.getByRole("button", { name: "Log out" })).toBeInViewport();

  // Wheel over the page moves the page; the sidebar stays where it is.
  const before = await aside.evaluate((el) => el.scrollTop);
  await page.mouse.move(a.x + a.width + 400, a.y + 300);
  await page.mouse.wheel(0, 600);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  expect(await aside.evaluate((el) => el.scrollTop)).toBe(before);
});

import type { Page } from "@playwright/test";
import { expect, test, useFixtureLibrary } from "./fixtures";

useFixtureLibrary();

test("an estimated dot shows its confidence on hover, and clicking a cell opens the row", async ({
  page,
}) => {
  await page.goto("/");
  const one = page.getByRole("row").filter({ has: page.getByRole("button", { name: "One", exact: true }) });
  const dot = one.getByRole("cell", { name: /Breezes Of The Elect/ }).locator(".est");
  await expect(dot).toHaveAttribute("title", "estimated, 60% confidence");
  await dot.hover();
  const box = await dot.boundingBox();
  if (box === null) throw new Error("the dot is not drawn");
  const hit = await page.evaluate(
    ({ x, y }) => document.elementFromPoint(x, y)?.closest("[title]")?.getAttribute("title") ?? null,
    { x: box.x + box.width / 2, y: box.y + box.height / 2 },
  );
  expect(hit).toBe("estimated, 60% confidence");

  await one.getByRole("cell", { name: "Breezes", exact: true }).click();
  await expect(one.getByRole("button", { name: "One", exact: true })).toHaveAttribute("aria-current", "true");
});

const pageOverflow = (page: Page): Promise<number> =>
  page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight);

test("the page does not scroll when the table or the editor overflows its own scroller", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 200 });
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Views" })
    .getByRole("button", { name: /^Library/ })
    .click();
  const wrap = page.locator(".table-wrap");
  await expect.poll(() => wrap.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
  expect(await pageOverflow(page)).toBeLessThanOrEqual(0);

  await page.setViewportSize({ width: 1200, height: 700 });
  await page.locator("[data-row]").first().click();
  const drawer = page.locator(".drawer");
  await expect.poll(() => drawer.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
  expect(await pageOverflow(page)).toBeLessThanOrEqual(0);
});

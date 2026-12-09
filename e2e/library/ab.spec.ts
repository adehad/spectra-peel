import { expect, library, test, useFixtureLibrary } from "./fixtures";

useFixtureLibrary();

test("B is offered once a track is built, level-matched, and Space and B play and switch", async ({
  page,
  request,
}) => {
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Views" })
    .getByRole("button", { name: /Library/ })
    .click();
  const open = page.getByRole("button", { name: "One", exact: true });
  const row = page.getByRole("row").filter({ has: open });
  await open.click();
  const ab = page.getByRole("group", { name: "Compare input and build" });
  await expect(ab.getByRole("button", { name: /^B / })).toBeDisabled();

  const outPeaks = /\/api\/peaks\/[^?]+\?which=out/;
  let release: (() => void) | undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(outPeaks, async (route) => {
    await released;
    await route.continue();
  });
  expect((await request.post("/api/build", { data: { ids: [library().ids.plain] } })).status()).toBe(202);
  await expect(row.getByText("✓ built")).toBeVisible({ timeout: 30_000 });

  await expect(ab.getByRole("button", { name: "B build" })).toBeEnabled();
  await expect(ab.getByText(/^B −\d+\.\d dB to match A's loudness$/)).toBeVisible();
  const strip = page.getByRole("figure", { name: "Built output on the input timeline" });
  await expect(strip).toHaveText("Loading the waveform…");
  release?.();
  await expect(strip.locator("figcaption")).toHaveCount(0);

  await open.focus();
  await page.keyboard.press("Space");
  await expect(ab.getByRole("button", { name: "Pause" })).toBeVisible();
  await page.keyboard.press("b");
  await expect(ab.getByRole("button", { name: "B build" })).toHaveAttribute("aria-pressed", "true");
  await expect(ab.getByRole("button", { name: "Pause" })).toBeVisible();
  await page.keyboard.press("Space");
  await expect(ab.getByRole("button", { name: "Play" })).toBeVisible();

  await ab.getByRole("button", { name: "Play" }).focus();
  await page.keyboard.press("b");
  await expect(ab.getByRole("button", { name: "A input" })).toHaveAttribute("aria-pressed", "true");

  await page.getByRole("button", { name: "Audition start" }).click();
  await expect(ab.getByRole("button", { name: "Pause" })).toBeVisible();
  await expect(ab.getByRole("button", { name: "Play" })).toBeVisible();
});

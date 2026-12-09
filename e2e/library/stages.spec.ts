import type { Locator, Page } from "@playwright/test";
import { isTrackDetail } from "../../apps/library/src/server/wire";
import { expect, library, openFirstTrack, openTrack, rebuild, test, useFixtureLibrary } from "./fixtures";

useFixtureLibrary();

const stages = (page: Page): Locator => page.getByRole("group", { name: "Stages" });

test("turns the leveller on, sets its range, rebuilds and draws its curve", async ({ page }) => {
  test.setTimeout(180_000);
  const id = await openFirstTrack(page);
  // The toggle shows the saved state, which arrives after the PATCH, so check() would see no change.
  const leveller = stages(page).getByRole("checkbox", { name: "Leveller" });
  await leveller.click();
  await expect(leveller).toBeChecked();
  const saved = page.waitForResponse((r) => r.request().method() === "PATCH" && r.ok());
  await page.getByRole("combobox", { name: "Leveller Range" }).selectOption("9");
  await saved;
  await rebuild(page, id);
  await expect(page.getByTestId("leveller-curve")).toBeVisible();
  await expect(page.getByRole("figure", { name: /^Leveller gain, [-+\d.]+ to [-+\d.]+ dB$/ })).toBeVisible();
  await page.reload();
  await openFirstTrack(page);
  await expect(stages(page).getByRole("checkbox", { name: "Leveller" })).toBeChecked();
  await expect(page.getByRole("combobox", { name: "Leveller Range" })).toHaveValue("9");
});

test("keeps the model stages disabled, with the server's reason", async ({ page }) => {
  await openFirstTrack(page);
  await expect(stages(page).getByRole("checkbox", { name: /^Denoise/ })).toBeDisabled();
  await expect(stages(page).getByRole("checkbox", { name: /^Singer split/ })).toBeDisabled();
  await expect(stages(page).getByText("(coming later)")).toHaveCount(2);
});

test("shows a range set from the CLI that is not one of the choices", async ({ page, request }) => {
  const id = library().ids.clicky;
  const body: unknown = await (await request.get(`/api/tracks/${id}`)).json();
  if (!isTrackDetail(body)) throw new Error("unexpected track response");
  const res = await request.patch(`/api/tracks/${id}`, {
    data: {
      clientId: "cli",
      rev: body.row.rev,
      patch: { stages: { leveller: true }, stageParams: { leveller: { rangeDb: 10, speed: "medium" } } },
    },
  });
  expect(res.ok()).toBe(true);
  await openTrack(page, "Clicky");
  const range = page.getByRole("combobox", { name: "Leveller Range" });
  await expect(range).toHaveValue("10");
  await expect(range.locator("option:checked")).toHaveText("±10 dB (set from the CLI)");
});

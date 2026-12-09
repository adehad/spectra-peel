import { TAG_ORDER, isTrackDetail } from "../../apps/library/src/server/wire";
import { expect, openTrack, test, useFixtureLibrary } from "./fixtures";

useFixtureLibrary();

test("Enter confirms the open track's estimates, records the review and moves on", async ({
  page,
  request,
}) => {
  await page.goto("/");
  const rows = page.locator("[data-row]");
  await expect(rows.nth(1)).toBeVisible();
  const firstId = await rows.first().getAttribute("data-row");
  const secondId = await rows.nth(1).getAttribute("data-row");
  const secondTitle = (await rows.nth(1).textContent()) ?? "";
  if (firstId === null || secondId === null) throw new Error("a row has no id");
  const first = page.locator(`[data-row="${firstId}"]`);
  const second = page.locator(`[data-row="${secondId}"]`);
  const before: unknown = await (await request.get(`/api/tracks/${firstId}`)).json();
  if (!isTrackDetail(before)) throw new Error("not a track detail");
  expect(TAG_ORDER.some((key) => before.track.tags[key]?.status === "estimated")).toBe(true);

  await first.click();
  await page.keyboard.press("Enter");

  await expect(page.getByRole("region", { name: `Editor for ${secondTitle}` })).toBeVisible();
  await expect(second).toBeFocused();
  await expect(page.getByRole("row").filter({ has: first })).toHaveClass(/\bdim\b/);
  const body: unknown = await (await request.get(`/api/tracks/${firstId}`)).json();
  if (!isTrackDetail(body)) throw new Error("not a track detail");
  expect(body.track.reviewedAt).toBeDefined();
  expect(TAG_ORDER.filter((key) => body.track.tags[key]?.status === "estimated")).toEqual([]);
});

test("the drawer shows the channel, offers no way to edit it, and the server refuses a change to it", async ({
  page,
  request,
}) => {
  const id = await openTrack(page, "One");
  await expect(page.getByLabel("Channel")).toHaveText("Some Channel");
  await expect(page.getByRole("textbox", { name: "Channel" })).toHaveCount(0);

  const before: unknown = await (await request.get(`/api/tracks/${id}`)).json();
  if (!isTrackDetail(before)) throw new Error("not a track detail");
  for (const patch of [{ channel: "Other" }, { tags: { channel: "Other" } }]) {
    const res = await request.patch(`/api/tracks/${id}`, {
      data: { clientId: "review-spec", rev: before.row.rev, patch },
    });
    expect(res.status()).toBe(400);
  }
  const after: unknown = await (await request.get(`/api/tracks/${id}`)).json();
  if (!isTrackDetail(after)) throw new Error("not a track detail");
  expect(after.track.channel).toBe("Some Channel");
  expect(after.row.rev).toBe(before.row.rev);
});

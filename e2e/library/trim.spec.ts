import type { Page } from "@playwright/test";
import { isRecord } from "../../apps/library/src/server/wire";
import { expect, library, test, useFixtureLibrary } from "./fixtures";

useFixtureLibrary();

async function savedTrimStart(): Promise<number | undefined> {
  const reply: unknown = await (await fetch(`${library().url}/api/tracks/${library().ids.clicky}`)).json();
  const edits = isRecord(reply) && isRecord(reply["track"]) ? reply["track"]["edits"] : undefined;
  const sec = isRecord(edits) ? edits["trimStartSec"] : undefined;
  return typeof sec === "number" ? sec : undefined;
}

async function box(page: Page, selector: Parameters<Page["locator"]>[0]) {
  const found = await page.locator(selector).boundingBox();
  if (found === null) throw new Error(`${selector} is not drawn`);
  return found;
}

test("a trim handle dragged with the mouse saves, and a drag past the view's edge stops at the edge", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Clicky", exact: true }).click();
  const zoom = page.getByRole("figure", { name: "Zoomed view" });
  const handle = zoom.getByRole("button", { name: /^Trim start/ });
  await expect(handle).toBeVisible();

  const strip = await box(page, ".strip.zoom");
  const start = await box(page, ".trim-start");
  const y = start.y + start.height / 2;
  await page.mouse.move(start.x + start.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(strip.x + strip.width * 0.1, y, { steps: 5 });
  await page.mouse.up();
  await expect.poll(savedTrimStart).toBeGreaterThan(1);
  // `fill` selects the text and then types. If the drag's saved value lands between the two, the field is
  // redrawn, the selection is lost and the typed time is appended to it.
  await expect(page.locator("#trim-start")).not.toHaveValue("0:00.000");

  await page.locator("#trim-start").fill("0:10.000");
  await page.locator("#trim-start").press("Enter");
  await expect.poll(savedTrimStart).toBe(10);
  await zoom.getByRole("button", { name: /^Event at/ }).click();
  const range = await page.locator(".zoom-tools .hint").innerText();
  const viewStart = Number(range.split(" to ")[0]?.split(":")[1]);
  await expect(handle).toBeVisible();

  const inView = await box(page, ".trim-start");
  await page.mouse.move(inView.x + inView.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(strip.x - 200, y, { steps: 8 });
  await expect(handle).toBeVisible();
  await page.mouse.up();
  await expect.poll(savedTrimStart).toBeCloseTo(viewStart, 0);
  const label = await handle.getAttribute("aria-label");

  const after = await box(page, ".trim-start");
  await page.mouse.move(after.x + after.width / 2, y);
  await page.mouse.move(after.x + after.width / 2 + 150, y, { steps: 5 });
  await expect(handle).toHaveAttribute("aria-label", label ?? "");
});

test("a trim saved elsewhere while the user types in its field leaves the typed text alone", async ({
  page,
  request,
}) => {
  const id = library().ids.clicky;
  await page.goto("/");
  await page.getByRole("button", { name: "Clicky", exact: true }).click();
  const end = page.locator("#trim-end");
  await end.fill("0:18.000");

  const reply: unknown = await (await request.get(`/api/tracks/${id}`)).json();
  const rev = isRecord(reply) && isRecord(reply["track"]) ? reply["track"]["rev"] : undefined;
  const saved = await request.patch(`/api/tracks/${id}`, {
    data: { clientId: "elsewhere", rev, patch: { edits: [{ kind: "trim-end", sec: 20 }] } },
  });
  expect(saved.status()).toBe(200);
  await expect(page.getByRole("button", { name: /^Trim end 0:20\.000/ })).toBeVisible();
  await expect(end).toHaveValue("0:18.000");

  await end.press("Enter");
  await expect(end).toHaveValue("0:18.000");
  await expect
    .poll(async () => {
      const after: unknown = await (await request.get(`/api/tracks/${id}`)).json();
      const edits = isRecord(after) && isRecord(after["track"]) ? after["track"]["edits"] : undefined;
      return isRecord(edits) ? edits["trimEndSec"] : undefined;
    })
    .toBe(18);
});

import { appendFileSync } from "node:fs";
import { join } from "node:path";
import type { APIRequestContext, Page } from "@playwright/test";
import {
  TAG_ORDER,
  isTrackDetail,
  isTracksResponse,
  needsReview,
  type TagKey,
} from "../../apps/library/src/server/wire";
import { expect, library, test, useFixtureLibrary } from "./fixtures";

useFixtureLibrary();

async function tagOf(
  request: APIRequestContext,
  id: string,
  key: TagKey,
): Promise<string | number | undefined> {
  const body: unknown = await (await request.get(`/api/tracks/${id}`)).json();
  return isTrackDetail(body) ? body.track.tags[key]?.value : undefined;
}

/** Sets a tag the way another tab would, through the API. */
async function setTagElsewhere(
  request: APIRequestContext,
  id: string,
  key: TagKey,
  value: string,
): Promise<void> {
  const body: unknown = await (await request.get(`/api/tracks/${id}`)).json();
  if (!isTrackDetail(body)) throw new Error("unexpected track response");
  const res = await request.patch(`/api/tracks/${id}`, {
    data: { clientId: "other-tab", rev: body.row.rev, patch: { tags: { [key]: value } } },
  });
  expect(res.ok()).toBe(true);
}

/** Opens the track in the Library tab and returns its id. */
async function openInLibrary(page: Page, name: string): Promise<string> {
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Views" })
    .getByRole("button", { name: /Library/ })
    .click();
  const button = page.getByRole("button", { name, exact: true });
  const id = await button.getAttribute("data-row");
  if (id === null) throw new Error(`no row for ${name}`);
  await button.click();
  return id;
}

test("a search with no results says so and clears", async ({ page }) => {
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Views" })
    .getByRole("button", { name: /Library/ })
    .click();
  await page.getByRole("searchbox", { name: "Search" }).fill("zzzz no such track");
  const empty = page.locator(".empty").filter({ hasText: "No tracks match" });
  await expect(empty).toBeVisible();
  await empty.getByRole("button", { name: "Clear filters" }).click();
  await expect(page.getByRole("table")).toBeVisible();
});

test("a value refused because the track moved on stays highlighted until re-applied", async ({
  page,
  request,
}) => {
  const id = await openInLibrary(page, "Clicky");
  let refused = false;
  await page.route("**/api/tracks/*", async (route) => {
    if (route.request().method() === "PATCH" && !refused) {
      refused = true;
      await route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({ error: "stale" }),
      });
    } else {
      await route.continue();
    }
  });
  const field = page.getByRole("textbox", { name: "Genre" });
  await field.fill("Madih");
  await field.press("Tab");
  await expect(page.getByRole("button", { name: "Re-apply" })).toBeVisible();
  await expect(field).toHaveValue("Madih");
  await page.getByRole("button", { name: "Re-apply" }).click();
  await expect(page.getByRole("button", { name: "Re-apply" })).toBeHidden();
  expect(await tagOf(request, id, "genre")).toBe("Madih");
});

test("an unreachable server shows a retrying banner and the typed value is sent when it is back", async ({
  page,
  request,
}) => {
  const id = await openInLibrary(page, "One");
  await page.route("**/api/**", (route) => route.abort());
  const field = page.getByRole("textbox", { name: "Title" });
  await field.fill("One, offline");
  await field.press("Tab");
  await expect(page.getByRole("alert").filter({ hasText: "unreachable" })).toBeVisible();
  await expect(field).toHaveValue("One, offline");
  await page.unroute("**/api/**");
  await expect(page.getByRole("alert").filter({ hasText: "unreachable" })).toBeHidden();
  await expect.poll(() => tagOf(request, id, "title")).toBe("One, offline");
});

test("a value changed in another tab while this one was offline is not overwritten on reconnect", async ({
  context,
  page,
  request,
}) => {
  const id = await openInLibrary(page, "Bi Fatima");
  // Offline drops the event stream as well, so the other tab's change is not announced to this one.
  await context.setOffline(true);
  const field = page.getByRole("textbox", { name: "Performer" });
  await field.fill("Mine");
  await field.press("Tab");
  await expect(page.getByRole("alert").filter({ hasText: "unreachable" })).toBeVisible();
  await setTagElsewhere(request, id, "performer", "Theirs");
  await context.setOffline(false);
  await expect(page.getByRole("button", { name: "Re-apply" })).toBeVisible();
  await expect(field).toHaveValue("Mine");
  expect(await tagOf(request, id, "performer")).toBe("Theirs");
});

test("a refused value refreshes the track, so a later offline value on it is held as a conflict too", async ({
  page,
  request,
}) => {
  const id = await openInLibrary(page, "Bi Fatima");
  let refused = false;
  await page.route("**/api/tracks/*", async (route) => {
    if (route.request().method() === "PATCH" && !refused) {
      refused = true;
      await setTagElsewhere(request, id, "genre", "Theirs");
      await route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({ error: "stale" }),
      });
    } else {
      await route.continue();
    }
  });
  await page.route("**/api/**", (route) => route.abort());
  for (const [name, text] of [
    ["Maqam", "Bayati"],
    ["Genre", "Mine"],
  ] as const) {
    const field = page.getByRole("textbox", { name });
    await field.fill(text);
    await field.press("Tab");
  }
  await expect(page.getByRole("alert").filter({ hasText: "2 unsaved values" })).toBeVisible();
  await page.unroute("**/api/**");
  await expect(page.getByRole("button", { name: "Re-apply" })).toHaveCount(2);
  await expect(page.getByRole("textbox", { name: "Genre" })).toHaveValue("Mine");
  expect(await tagOf(request, id, "genre")).toBe("Theirs");
});

test("Use theirs, clicked while the field has focus, keeps the other value", async ({ page, request }) => {
  const id = await openInLibrary(page, "Clicky");
  let refused = false;
  await page.route("**/api/tracks/*", async (route) => {
    if (route.request().method() === "PATCH" && !refused) {
      refused = true;
      await setTagElsewhere(request, id, "performer", "Theirs");
      await route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({ error: "stale" }),
      });
    } else {
      await route.continue();
    }
  });
  const field = page.getByRole("textbox", { name: "Performer" });
  await field.fill("Mine");
  await field.press("Tab");
  await expect(page.getByRole("button", { name: "Use theirs" })).toBeVisible();
  await field.focus();
  await page.getByRole("button", { name: "Use theirs" }).click();
  await expect(field).toHaveValue("Theirs");
  await expect(page.getByRole("button", { name: "Use theirs" })).toBeHidden();
  // Patches to one track run in order, so once this one is saved any patch the click sent has landed.
  const maqam = page.getByRole("textbox", { name: "Maqam" });
  await maqam.fill("Rast");
  await maqam.press("Tab");
  await expect.poll(() => tagOf(request, id, "maqam")).toBe("Rast");
  expect(await tagOf(request, id, "performer")).toBe("Theirs");
});

test("an empty review queue says review is done, with counts", async ({ page, request }) => {
  const body: unknown = await (await request.get("/api/tracks")).json();
  if (!isTracksResponse(body)) throw new Error("unexpected tracks response");
  for (const row of body.rows.filter(needsReview)) {
    const confirm = TAG_ORDER.filter((key) => row.tags[key]?.status === "estimated");
    const res = await request.patch(`/api/tracks/${row.id}`, {
      data: { clientId: "states-spec", rev: row.rev, patch: { confirm, reviewed: true } },
    });
    expect(res.ok()).toBe(true);
  }
  const kept = body.rows.filter((r) => !r.excluded);
  const events = kept.reduce((n, r) => n + r.eventCount, 0);
  await page.goto("/");
  await expect(page.getByText("Review done.")).toBeVisible();
  await expect(page.getByText(`${kept.length} tracks confirmed.`)).toBeVisible();
  await expect(page.getByText(new RegExp(`of ${events} loud events handled`))).toBeVisible();
  await expect(page.getByRole("table")).toBeHidden();
});

/** Leaves the server refusing every write, so it runs last. */
test("an outside edit stops saving and asks for a restart", async ({ page, request }) => {
  const id = await openInLibrary(page, "Clicky");
  appendFileSync(join(library().paths.out, "manifest.json"), "\n");
  const field = page.getByRole("textbox", { name: "Poet" });
  await field.fill("Imam al-Busiri");
  await field.press("Tab");
  const banner = page.getByRole("alert").filter({ hasText: "Changes are not being saved" });
  await expect(banner).toBeVisible();
  expect(await tagOf(request, id, "poet")).not.toBe("Imam al-Busiri");
  await page.reload();
  await expect(banner).toBeVisible();
});

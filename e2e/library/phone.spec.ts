import { expect, test, useFixtureLibrary } from "./fixtures";

useFixtureLibrary();

test.use({ viewport: { width: 844, height: 390 }, hasTouch: true, isMobile: true });

test("on a landscape phone the editor takes the whole screen, with 44 px targets", async ({ page }) => {
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Views" })
    .getByRole("button", { name: /Library/ })
    .tap();
  await page.getByRole("button", { name: "Clicky", exact: true }).tap();
  const editor = page.getByRole("region", { name: "Editor for Clicky" });
  await expect(editor).toBeVisible();
  await expect(page.getByRole("table")).toBeHidden();
  await expect(editor.getByRole("button", { name: /^Editor height/ })).toBeHidden();

  const marker = editor.getByRole("button", { name: /^Event at/ }).first();
  await expect(marker).toBeVisible();
  for (const target of [marker, editor.getByRole("button", { name: "Back to the table" })]) {
    const box = await target.boundingBox();
    expect(box?.width ?? 0).toBeGreaterThanOrEqual(44);
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
  }
  for (const button of await editor.getByRole("button").all()) {
    if (!(await button.isVisible())) continue;
    expect((await button.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
  }

  await editor.getByRole("button", { name: "Back to the table" }).tap();
  await expect(page.getByRole("table")).toBeVisible();
  await expect(page.getByRole("button", { name: "Clicky", exact: true })).toBeFocused();
});

test("on a landscape phone Esc closes the editor and returns to the row", async ({ page }) => {
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Views" })
    .getByRole("button", { name: /Library/ })
    .tap();
  await page.getByRole("button", { name: "Clicky", exact: true }).tap();
  await expect(page.getByRole("region", { name: "Editor for Clicky" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("region", { name: "Editor for Clicky" })).toBeHidden();
  await expect(page.getByRole("button", { name: "Clicky", exact: true })).toBeFocused();
});

test("on a landscape phone Enter in a tag field moves the full-screen editor to the next track", async ({
  page,
}) => {
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Views" })
    .getByRole("button", { name: /Library/ })
    .tap();
  await page.getByRole("button", { name: "Clicky", exact: true }).tap();
  await page.getByRole("region", { name: "Editor for Clicky" }).locator("#tag-genre").focus();
  await page.keyboard.press("Enter");
  const editor = page.getByRole("region", { name: /^Editor for (?!Clicky$)/ });
  await expect(editor).toBeVisible();
  await expect(editor.getByRole("button", { name: "Back to the table" })).toBeFocused();

  await page.keyboard.press("Control+z");
  const notice = page.locator(".notice");
  await expect(notice).toHaveText(/^Undone/);
  const onTop = await notice.evaluate((el) => {
    const box = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  });
  expect(onTop).toBe(true);
});

test("on a landscape phone Esc saves a typed tag before closing, and stays on one that does not parse", async ({
  page,
}) => {
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Views" })
    .getByRole("button", { name: /Library/ })
    .tap();
  await page.getByRole("button", { name: "Clicky", exact: true }).tap();
  const editor = page.getByRole("region", { name: "Editor for Clicky" });
  await editor.locator("#tag-year").fill("abc");
  await page.keyboard.press("Escape");
  await expect(page.locator("#tag-year")).toBeFocused();
  await expect(editor).toBeVisible();

  await editor.locator("#tag-year").fill("1999");
  await page.keyboard.press("Escape");
  await expect(editor).toBeHidden();
  await expect(page.getByRole("button", { name: "Clicky", exact: true })).toBeFocused();

  await page.reload();
  await page
    .getByRole("navigation", { name: "Views" })
    .getByRole("button", { name: /Library/ })
    .tap();
  await page.getByRole("button", { name: "Clicky", exact: true }).tap();
  await expect(page.locator("#tag-year")).toHaveValue("1999");
});

test("crossing the 900 px breakpoint with a track open keeps focus on the editor or its row", async ({
  page,
}) => {
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Views" })
    .getByRole("button", { name: /Library/ })
    .tap();
  await page.getByRole("button", { name: "Clicky", exact: true }).tap();
  await page.getByRole("button", { name: "Back to the table" }).focus();
  await page.setViewportSize({ width: 1200, height: 800 });
  await expect(page.getByRole("button", { name: "Clicky", exact: true })).toBeFocused();
  await page.setViewportSize({ width: 844, height: 390 });
  await expect(page.getByRole("button", { name: "Back to the table" })).toBeFocused();
});

test("on a landscape phone the bulk edit keeps its field and value while a track is open", async ({
  page,
}) => {
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Views" })
    .getByRole("button", { name: /Library/ })
    .tap();
  await page.locator(".tracks tbody .col-select input").first().tap();
  const bulk = page.getByRole("region", { name: "Bulk edit" });
  await bulk.getByRole("combobox", { name: "Field" }).selectOption({ label: "Genre" });
  await bulk.getByRole("textbox", { name: "Value" }).fill("Madih");
  await expect(bulk.getByText(/^changes \d+/)).toBeVisible();

  await page.getByRole("button", { name: "Clicky", exact: true }).tap();
  await page.getByRole("button", { name: "Back to the table" }).tap();
  await expect(bulk.getByRole("combobox", { name: "Field" })).toHaveValue("genre");
  await expect(bulk.getByRole("textbox", { name: "Value" })).toHaveValue("Madih");
  await expect(bulk.getByText(/^changes \d+/)).toBeVisible();
});

test("on a landscape phone a marker stays tappable over a trim handle", async ({ page }) => {
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Views" })
    .getByRole("button", { name: /Library/ })
    .tap();
  await page.getByRole("button", { name: "Clicky", exact: true }).tap();
  const editor = page.getByRole("region", { name: "Editor for Clicky" });
  await editor.locator("#trim-start").fill("0:11.9");
  await editor.locator("#trim-start").press("Enter");
  await expect(editor.getByRole("button", { name: /^Trim start 0:11\.900/ })).toBeVisible();
  const marker = editor
    .getByRole("figure", { name: "Zoomed view" })
    .getByRole("button", { name: /^Event at/ });
  const onTop = await marker.evaluate((el) => {
    const box = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  });
  expect(onTop).toBe(true);
});

test("on a landscape phone the offline banner shows over the editor and clear of the notice", async ({
  page,
}) => {
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Views" })
    .getByRole("button", { name: /Library/ })
    .tap();
  await page.getByRole("button", { name: "Clicky", exact: true }).tap();
  const editor = page.getByRole("region", { name: "Editor for Clicky" });
  await expect(editor).toBeVisible();

  await page.route("**/api/**", (route) => route.abort());
  const field = editor.getByRole("textbox", { name: "Genre" });
  await field.fill("Madih");
  await field.press("Tab");
  const banner = page.getByRole("alert").filter({ hasText: "unreachable" });
  await expect(banner).toBeVisible();
  await editor.getByRole("button", { name: "Back to the table" }).focus();
  await page.keyboard.press("Control+z");
  await expect(page.locator(".notice")).toHaveText(/unreachable/);
  const onTop = await banner.evaluate((el) => {
    const box = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  });
  expect(onTop).toBe(true);
  const b = await banner.boundingBox();
  const n = await page.locator(".notice").boundingBox();
  if (b === null || n === null) throw new Error("banner or notice has no box");
  expect(n.y + n.height <= b.y || b.y + b.height <= n.y).toBe(true);

  await editor.evaluate((el) => el.scrollTo(0, el.scrollHeight));
  const last = await editor.locator(":scope > *").last().boundingBox();
  const shown = await banner.boundingBox();
  if (last === null || shown === null) throw new Error("editor content or banner has no box");
  // scrollHeight and scrollTop are whole pixels, so content of fractional height stops short by under one.
  expect(last.y + last.height).toBeLessThan(shown.y + 1);
  await page.unroute("**/api/**");
});

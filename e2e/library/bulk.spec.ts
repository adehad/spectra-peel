import { expect, test, useFixtureLibrary } from "./fixtures";

useFixtureLibrary();

test("a bulk edit is previewed, applied, and reaches another tab of the same browser", async ({
  page,
  context,
}) => {
  const other = await context.newPage();
  await other.goto("/");
  await expect(other.getByRole("button", { name: /^Library/ })).toHaveAccessibleName("Library 5");
  await page.goto("/");
  await expect(page.getByRole("status").filter({ hasText: "edited, not built" })).toHaveText(
    "5 edited, not built",
  );
  for (const title of ["One", "Clicky", "Bi Fatima"]) {
    await page.getByRole("checkbox", { name: `Select ${title}` }).check();
  }
  await page.getByRole("button", { name: "Clicky", exact: true }).click();
  const performer = page.getByRole("region", { name: "Editor for Clicky" }).getByRole("textbox", {
    name: "Performer",
  });
  await expect(performer).toHaveValue("");
  const bar = page.getByRole("region", { name: "Bulk edit" });
  await bar.getByRole("combobox", { name: "Field" }).selectOption("performer");
  await bar.getByRole("textbox", { name: "Value" }).fill("Burda Ensemble");
  await expect(bar.getByRole("status")).toHaveText("changes 3, skips 0 confirmed");
  await bar.getByRole("button", { name: "Apply" }).click();
  await expect(page.getByText("Performer changed on 3 tracks")).toBeVisible();
  await expect(performer).toHaveValue("Burda Ensemble");
  await expect(bar.getByRole("status")).toHaveText("changes 0, skips 0 confirmed");

  await bar.getByRole("textbox", { name: "Value" }).fill("Burda");
  await expect(bar.getByRole("status")).toHaveText("changes 0, skips 3 confirmed");
  await bar.getByRole("checkbox", { name: "Include confirmed" }).check();
  await expect(bar.getByRole("status")).toHaveText("changes 3, skips 0 confirmed");

  const clicky = other.getByRole("row").filter({ has: other.getByRole("button", { name: "Clicky" }) });
  await expect(clicky.getByRole("cell", { name: "Burda Ensemble" })).toBeVisible();
});

test("an empty bulk value changes nothing until Clear this field is ticked", async ({ page }) => {
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Views" })
    .getByRole("button", { name: /^Library/ })
    .click();
  for (const title of ["One", "Clicky", "Bi Fatima"]) {
    await page.getByRole("checkbox", { name: `Select ${title}` }).check();
  }
  const bar = page.getByRole("region", { name: "Bulk edit" });
  await bar.getByRole("combobox", { name: "Field" }).selectOption("genre");
  await expect(bar.getByRole("status")).toHaveText("changes 0, skips 0 confirmed");
  await expect(bar.getByRole("button", { name: "Apply" })).toBeDisabled();

  await bar.getByRole("checkbox", { name: "Clear this field" }).check();
  await expect(bar.getByRole("textbox", { name: "Value" })).toBeDisabled();
  await expect(bar.getByRole("status")).toHaveText("changes 1, skips 0 confirmed");
  await bar.getByRole("button", { name: "Apply" }).click();
  await expect(page.getByText("Genre changed on 1 track")).toBeVisible();
  await expect(bar.getByRole("checkbox", { name: "Clear this field" })).not.toBeChecked();
  await expect(bar.getByRole("status")).toHaveText("changes 0, skips 0 confirmed");
});

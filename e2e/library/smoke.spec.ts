import { expect, library, test, useFixtureLibrary } from "./fixtures";

useFixtureLibrary();

test("the server serves the client, which loads the library", async ({ page }) => {
  await page.goto("/");
  await expect(page).toHaveURL(`${library().url}/`);
  await expect(page).toHaveTitle("Library curation");
  const views = page.getByRole("navigation", { name: "Views" });
  await expect(views.getByRole("button", { name: /Review/ })).toHaveAttribute("aria-current", "page");
  await expect(views.getByRole("button", { name: /Library/ })).toBeVisible();
  await expect(page.getByText("5 tracks loaded.")).toBeVisible();
});

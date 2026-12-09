import { expect, library, test, useFixtureLibrary } from "./fixtures";

useFixtureLibrary();

test("the server serves the client, which loads the library", async ({ page }) => {
  await page.goto("/");
  await expect(page).toHaveURL(`${library().url}/`);
  await expect(page).toHaveTitle("Library curation");
  const views = page.getByRole("navigation", { name: "Views" });
  const review = views.getByRole("button", { name: /^Review/ });
  const all = views.getByRole("button", { name: /^Library/ });
  await expect(review).toHaveAttribute("aria-current", "page");
  await expect(review).toHaveAccessibleName("Review 3");
  await expect(all).toHaveAccessibleName("Library 5");
  await expect(page.getByText("Queue frozen: 3 rows.")).toBeVisible();
  await all.click();
  await expect(page.getByText("5 tracks", { exact: true })).toBeVisible();
});

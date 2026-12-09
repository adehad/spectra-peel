import { isTrackDetail } from "../../apps/library/src/server/wire";
import { expect, openTrack, rebuild, test, useFixtureLibrary } from "./fixtures";

useFixtureLibrary();

test("ducks a loud event, then rebuilds the changed tracks", async ({ page, request }) => {
  test.setTimeout(180_000);
  const id = await openTrack(page, "Clicky");

  const editor = page.getByRole("region", { name: "Editor for Clicky" });
  await editor
    .getByRole("button", { name: /^Event at/ })
    .first()
    .click();
  const duck = editor.getByRole("button", { name: "Duck", exact: true });
  await expect(duck).toHaveClass(/\bsuggested\b/);
  await duck.click();
  await expect(editor.getByText(/^ducked /)).toBeVisible();

  await rebuild(page, id);

  const body: unknown = await (await request.get(`/api/tracks/${id}`)).json();
  if (!isTrackDetail(body)) throw new Error("not a track detail");
  expect(body.track.edits?.ducks).toHaveLength(1);
  expect(body.row.state).toBe("built");
});

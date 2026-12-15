import type { Locator, Page } from "@playwright/test";
import { modelDirs } from "../../apps/library/src/models";
import { isTrackDetail } from "../../apps/library/src/server/wire";
import { STEMS_MODEL_VAR, addStemsModel, stemsModelFile } from "../../apps/library/src/testing/models";
import {
  changeTrack,
  expect,
  library,
  openFirstTrack,
  openTrack,
  rebuild,
  test,
  useFixtureLibrary,
} from "./fixtures";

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

test("keeps the singer split disabled, with the server's reason", async ({ page }) => {
  await openFirstTrack(page);
  await expect(stages(page).getByRole("checkbox", { name: /^Singer split/ })).toBeDisabled();
  await expect(stages(page).getByText("(coming later)")).toHaveCount(1);
});

test("denoise asks for HT-Demucs, then shows its warning, runs on request with voice forward and reports where it ran", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await openFirstTrack(page);
  const denoise = stages(page).getByRole("checkbox", { name: "Denoise" });
  await expect(denoise).toBeDisabled();
  await expect(stages(page).getByText("run library models add htdemucs-stems <file>")).toBeVisible();
  test.skip(stemsModelFile() === undefined, `set ${STEMS_MODEL_VAR} to htdemucs-stems.onnx to run denoise`);
  await addStemsModel(modelDirs(library().paths.out));
  await page.reload();
  await openFirstTrack(page);
  await denoise.click();
  await expect(denoise).toBeChecked();
  await expect(stages(page).getByRole("note")).toContainText("trained on speech");
  await expect(page.getByTestId("stage-state-denoise")).toHaveText("not run");
  const voiceForward = page.getByRole("combobox", { name: "Denoise Voice forward" });
  await expect(voiceForward).toHaveValue("null");
  const saved = page.waitForResponse((r) => r.request().method() === "PATCH" && r.ok());
  await voiceForward.selectOption("6");
  await saved;
  await expect(page.getByRole("button", { name: "S", exact: true })).toBeVisible();
  const run = await page.request.post("/api/stages/run", { data: {} });
  expect(run.status()).toBe(202);
  await expect(page.getByTestId("stage-state-denoise")).toContainText("done in", { timeout: 120_000 });
  await expect(voiceForward).toHaveValue("6");
  await page.getByRole("button", { name: "S", exact: true }).click();
  await expect(page.getByRole("button", { name: "S", exact: true })).toHaveAttribute("aria-pressed", "true");
});

test("suggests cleanup where the analysis found damage, then applies its steps on request", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await changeTrack(library().ids.clicky, (track) => {
    track.detection = {
      key: "e2e",
      measures: {
        seconds: 24,
        hiss: { floorDb: -20, midFloorDb: -23, spreadDb: 5, tiltDb: 0, levelDbfs: -40 },
        hum: { mainsHz: 60, lines: [] },
        mono: { lowCoherence: 1, highCoherence: 0.2, sideSpreadDb: 3 },
        clip: { peakDbfs: 2, nearFullShare: 0.01, flatRuns: 1000, flatSeconds: 24 },
      },
      plan: { declip: true, monoFold: true, notchHz: [60.01], denoise: { nr: 12, nf: -40, gs: 10 } },
    };
  });
  await openTrack(page, "Clicky");
  const cleanup = stages(page).getByRole("checkbox", { name: /^Cleanup/ });
  const suggestion = page.getByTestId("stage-suggestion-cleanup");
  await expect(suggestion).toHaveText("suggested: hard clipping (declip), tape hiss, mains hum, mono source");
  await cleanup.click();
  await expect(cleanup).toBeChecked();
  await expect(suggestion).toHaveCount(0);
  await expect(page.getByTestId("cleanup-steps")).toHaveText(
    "Steps: declip, mono fold, hum notches at 60 Hz, hiss reduced by up to 12 dB.",
  );
  await expect(page.getByTestId("stage-state-cleanup")).toHaveText("not run");
  const run = await page.request.post("/api/stages/run", { data: { ids: [library().ids.clicky] } });
  expect(run.status()).toBe(202);
  await expect(page.getByTestId("stage-state-cleanup")).toContainText("done in", { timeout: 60_000 });
});

test("shows an EQ set from the CLI and applies it where the analysis found nothing", async ({ page }) => {
  test.setTimeout(120_000);
  await changeTrack(library().ids.clicky, (track) => {
    if (track.detection !== undefined) track.detection.plan = { declip: false, monoFold: false, notchHz: [] };
    track.stages.cleanup = true;
    track.stageParams = {
      cleanup: {
        eq: [
          { hz: 3700, q: 2, gainDb: -3.5 },
          { hz: 155, q: 4, gainDb: -3 },
        ],
      },
    };
  });
  await openTrack(page, "Clicky");
  await expect(page.getByTestId("cleanup-steps")).toHaveText("The analysis found nothing to clean.");
  await expect(page.getByTestId("cleanup-eq")).toHaveText(
    "EQ (set from the CLI): 3700 Hz Q 2 -3.5 dB, 155 Hz Q 4 -3 dB.",
  );
  const run = await page.request.post("/api/stages/run", { data: { ids: [library().ids.clicky] } });
  expect(run.status()).toBe(202);
  await expect(page.getByTestId("stage-state-cleanup")).toContainText("done in", { timeout: 60_000 });
  const body: unknown = await (await page.request.get(`/api/tracks/${library().ids.clicky}`)).json();
  if (!isTrackDetail(body)) throw new Error("unexpected track response");
  expect(body.track.stageResults?.cleanup?.file).toMatch(/^stages\/.+\.flac$/);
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

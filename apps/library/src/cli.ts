import { access, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { AUDIO_STAGES } from "./audiostages";
import {
  analyseTrack,
  binDir,
  foldersOverlap,
  inputPath,
  metaDir,
  pool,
  pruneStale,
  sourcesDir,
  stageFailures,
  stagesPending,
  stamp,
  templatesDir,
  type Paths,
} from "./build";
import { CHIME_RATE, loadTemplates, saveTemplate } from "./chime";
import {
  DropConflictError,
  REMAP_WITHIN_SEC,
  applyEdit,
  dropTrack,
  formatTrack,
  undropTrack,
  type EditCommand,
} from "./curate";
import { CLEANUP_WARNING } from "./cleanup";
import { DENOISE_WARNING } from "./denoise";
import { downloadTrack, fetchTrackMeta, isFetchableUrl, tracksToDownload } from "./download";
import { inputDuration } from "./envelope";
import { decodeMono } from "./ffmpeg";
import {
  loadMatches,
  matchesFile,
  matchTracks,
  nativeFeatures,
  readFingerprint,
  saveMatches,
  type FingerprintTrack,
  type MatchOptions,
} from "./fingerprint";
import { buildGroups, clusterPartners, formatGroups } from "./groups";
import { allocatePath, assignPaths, setVersionLabel } from "./ledger";
import { acquireLock, withLock } from "./lock";
import { DRAFT_TEMPLATES, formatLoo, gatePasses, leaveOneOut, rankFamilies } from "./maqam";
import { LABEL_COUNT, labelledSamples, labelsCsv, parseLabels, pickLabelTracks } from "./maqamlabels";
import { TAG_KEYS, loadManifest, saveManifest, type Analysis, type Manifest, type Track } from "./manifest";
import { addModel, ensureModel, isModelId, modelDirs, modelStatus, neededModels } from "./models";
import { scan } from "./scan";
import { isAudioStageName } from "./stage-view";
import {
  ModelLane,
  applyStageSettings,
  effectiveStageFile,
  formatStages,
  pruneStages,
  type StageProgress,
} from "./stages";
import { TAPE_FLAGS } from "./tape";
import { exportRows, foldTitles, importRows } from "./tagsio";
import { TrackJobError, applyTrackOutput } from "./track-work";
import { TRIAL_MIN_TRACKS, exportTrial, parseAt } from "./trial";
import { withWorkers } from "./workers";
import { ensureYtDlp, updateYtDlp } from "./ytdlp";

const USAGE =
  "commands: scan, download, models, meta [--force], template add, tags export|import|fold-titles, analyse, fingerprint, " +
  "groups, build, stages, maqam, trial, drop, undrop, edit, label, show, status";
const EDIT_USAGE =
  "usage: edit <id> trim-start|trim-end <seconds|clear> | duck <eventId> [depth dB, positive: 6 ducks by -6 dB] | " +
  "ignore|unset <eventId> | reapply|discard";
const STAGES_USAGE =
  "usage: stages set <id> <stage>=on|off [param=value ...] | stages run [--id ID] [--stage S] [--force]";
const MODELS_USAGE = "usage: models status | models fetch [ID ...] | models add ID FILE";

const negative = process.argv.slice(2).find((arg) => /^-\.?\d/.test(arg));
if (negative !== undefined) {
  console.error(
    `got ${negative}: numbers are never negative here; a duck depth is positive dB, so 6 ducks by -6 dB`,
  );
  process.exit(1);
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    raw: { type: "string", default: ".library" },
    out: { type: "string", default: ".library-out" },
    jobs: { type: "string", default: "4" },
    id: { type: "string" },
    force: { type: "boolean", default: false },
    retry: { type: "boolean", default: false },
    keep: { type: "string" },
    take: { type: "string" },
    retain: { type: "string" },
    labels: { type: "string" },
    ids: { type: "string" },
    at: { type: "string" },
    stage: { type: "string" },
  },
});
const paths: Paths = { raw: resolve(values.raw), out: resolve(values.out) };
if (foldersOverlap(paths.raw, paths.out)) {
  console.error(`--raw (${paths.raw}) and --out (${paths.out}) must not be the same or inside each other`);
  process.exit(1);
}
const manifestPath = join(paths.out, "manifest.json");
const lockPath = join(paths.out, "manifest.lock");
const [command, ...args] = positionals;

function jobCount(): number {
  const jobs = Number(values.jobs);
  if (!Number.isInteger(jobs) || jobs < 1)
    throw new Error(`--jobs must be a positive integer, got ${values.jobs}`);
  return jobs;
}

function seconds(label: string, text: string): number {
  const n = Number(text);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${label} must be a number of seconds, got ${text}`);
  return n;
}

const warn = (line: string): void => console.warn(line);

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const showProgress = (e: StageProgress): void => {
  const eta = e.etaSeconds === null ? "" : `, about ${Math.round(e.etaSeconds)} s left`;
  console.log(`${e.id} ${e.stage} ${Math.round(e.fraction * 100)}%${eta}`);
};

/** Read through a call, since a check earlier in the same function narrows `signal.aborted` for the checker. */
const stopped = (signal: AbortSignal): boolean => signal.aborted;

/**
 * Runs `work` with a signal that the first Ctrl+C aborts, so a running audio stage stops and leaves no output;
 * a second Ctrl+C exits at once.
 */
async function interruptible<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const onInt = (): void => {
    if (controller.signal.aborted) process.exit(130);
    console.warn("stopping; press Ctrl+C again to quit at once");
    controller.abort(new Error("stopped by Ctrl+C"));
  };
  process.on("SIGINT", onInt);
  try {
    return await work(controller.signal);
  } finally {
    process.off("SIGINT", onInt);
    if (controller.signal.aborted) process.exitCode = 130;
  }
}

/** `--id` picks one track, which must not be dropped; otherwise every track that is not dropped. */
function selectTracks(m: Manifest): Track[] {
  const id = values.id;
  if (id === undefined) return m.tracks.filter((t) => t.excluded !== true);
  const chosen = m.tracks.find((t) => t.id === id);
  if (chosen === undefined) throw new Error(`no track with id ${id}`);
  if (chosen.excluded === true) throw new Error(`track ${id} is dropped`);
  return [chosen];
}

async function fingerprintTrack(t: Track, analysis: Analysis): Promise<FingerprintTrack> {
  return {
    id: t.id,
    title: t.tags.title?.value ?? t.tags.titleArabic?.value ?? "",
    performer: t.tags.performer?.value ?? "",
    input: inputPath(t, paths),
    trim: analysis.trim,
    coarse: await readFingerprint(join(paths.out, analysis.fingerprint)),
  };
}

async function withManifest(
  work: (m: Manifest, save: () => Promise<void>) => Promise<void> | void,
): Promise<void> {
  const lock = await acquireLock(lockPath, "cli");
  await withLock(lock, async () => {
    const manifest = await loadManifest(manifestPath);
    await work(manifest, () => saveManifest(manifestPath, manifest));
    await saveManifest(manifestPath, manifest);
  });
}

function findTrack(m: Manifest, id: string): Track {
  const track = m.tracks.find((t) => t.id === id);
  if (track === undefined) throw new Error(`no track with id ${id}`);
  return track;
}

function decibels(text: string): number {
  const n = Number(text);
  if (!Number.isFinite(n) || n < 0) throw new Error(`dB to duck by must be a positive number, got ${text}`);
  return n;
}

function editCommand(sub: string | undefined, rest: readonly string[]): EditCommand {
  const [first, second] = rest;
  switch (sub) {
    case "trim-start":
    case "trim-end":
      if (first === undefined) throw new Error(EDIT_USAGE);
      return { kind: sub, sec: first === "clear" ? undefined : seconds(sub, first) };
    case "duck":
      if (first === undefined) throw new Error(EDIT_USAGE);
      return second === undefined
        ? { kind: "duck", eventId: first }
        : { kind: "duck", eventId: first, gainDb: -decibels(second) };
    case "ignore":
    case "unset":
      if (first === undefined) throw new Error(EDIT_USAGE);
      return { kind: sub, eventId: first };
    case "reapply":
    case "discard":
      return { kind: sub };
    case undefined:
    default:
      throw new Error(EDIT_USAGE);
  }
}

function tagKeys(option: string, text: string | undefined): Set<string> {
  const keys = (text ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  for (const key of keys) {
    if (!TAG_KEYS.some((k) => k === key)) throw new Error(`--${option}: unknown tag ${key}`);
  }
  return new Set(keys);
}

/** The one other kept member of the dropped track's same-recording cluster, if there is exactly one. */
async function defaultKeep(m: Manifest, id: string): Promise<string | undefined> {
  const file = await loadMatches(matchesFile(paths.out));
  const partners = clusterPartners(buildGroups(m, file?.matches ?? []), m, id);
  if (partners.length > 1) {
    throw new Error(
      `${id} has ${partners.length} kept copies (${partners.join(", ")}); choose one with --keep`,
    );
  }
  return partners[0];
}

function count(m: Manifest, pred: (t: Track) => boolean): number {
  return m.tracks.filter(pred).length;
}

const TRIAL_USAGE =
  "usage: trial split export --ids a,b,c,d,e [--at id=sec,...] (--at is seconds into the raw file)";
const MAQAM_USAGE = "usage: maqam labels export <file.csv> | maqam eval --labels <file.csv>";

async function exportLabels(file: string): Promise<void> {
  const m = await loadManifest(manifestPath);
  const picked = pickLabelTracks(m.tracks);
  if (picked.length < LABEL_COUNT)
    throw new Error(`only ${picked.length} analysed tracks; ${LABEL_COUNT} needed`);
  await writeFile(file, labelsCsv(picked), { encoding: "utf8", flag: "wx" });
  console.log(
    `wrote ${picked.length} tracks to ${file}; fill in the family of at least ${LABEL_COUNT} by ear`,
  );
}

/** The gate: leave-one-out accuracy on the user's blind labels, against the draft templates. */
async function evalLabels(file: string): Promise<void> {
  const m = await loadManifest(manifestPath);
  const { labels, problems } = parseLabels(await readFile(file, "utf8"));
  for (const line of problems) console.warn(`skipped ${line}`);
  const { samples, skipped } = await labelledSamples(m, labels, paths);
  for (const line of skipped) console.warn(`skipped ${line}`);
  if (samples.length < LABEL_COUNT)
    throw new Error(`${samples.length} labelled tracks usable, ${LABEL_COUNT} needed`);
  const summary = leaveOneOut(
    samples.map((s) => ({ family: s.family, ranked: rankFamilies(s.histogram, s.tonics, DRAFT_TEMPLATES) })),
  );
  process.stdout.write(formatLoo(summary));
  if (!gatePasses(summary)) process.exitCode = 1;
}

async function main(): Promise<void> {
  switch (command) {
    case "scan":
      return withManifest(async (m) => {
        const { added, failed } = await scan(paths.raw, m);
        for (const f of failed) console.error(`failed ${f.raw}: ${f.message}`);
        console.log(`added ${added}, ${failed.length} failed, ${m.tracks.length} tracks in manifest`);
      });
    case "download": {
      const jobs = jobCount();
      return withManifest(async (m, save) => {
        const todo = await tracksToDownload(m, {
          retry: values.retry,
          exists: (path) =>
            access(path).then(
              () => true,
              () => false,
            ),
        });
        if (todo.length === 0) {
          console.log("nothing to download");
          return;
        }
        const yt = await ensureYtDlp(binDir(paths));
        await updateYtDlp(yt);
        let done = 0;
        await pool(todo, jobs, async (t) => {
          t.download = await downloadTrack(t, sourcesDir(paths), yt);
          console.log(`[${++done}/${todo.length}] ${t.download.status} ${t.raw}`);
          await save();
        });
      });
    }
    case "meta": {
      const jobs = jobCount();
      return withManifest(async (m, save) => {
        const todo = m.tracks.filter((t) => t.sourceUrl !== undefined && isFetchableUrl(t.sourceUrl));
        const yt = await ensureYtDlp(binDir(paths));
        let done = 0;
        let failures = 0;
        await pool(todo, jobs, async (t) => {
          const { status, error } = await fetchTrackMeta(t, metaDir(paths), yt, values.force);
          if (status === "failed") failures++;
          console.log(
            `[${++done}/${todo.length}] ${status} ${t.raw}${error === undefined ? "" : `: ${error}`}`,
          );
          await save();
        });
        if (failures > 0) process.exitCode = 1;
      });
    }
    case "template": {
      const [sub, name, raw, start, end] = args;
      if (
        sub !== "add" ||
        name === undefined ||
        raw === undefined ||
        start === undefined ||
        end === undefined
      ) {
        throw new Error("usage: template add <name> <rawRelativePath> <startSec> <endSec>");
      }
      const startSec = seconds("startSec", start);
      const endSec = seconds("endSec", end);
      if (endSec <= startSec) throw new Error("endSec must be greater than startSec");
      const pcm = await decodeMono(join(paths.raw, raw), startSec, endSec - startSec, CHIME_RATE);
      await saveTemplate(templatesDir(paths), name, pcm);
      console.log(`saved ${name}: ${(pcm.length / CHIME_RATE).toFixed(2)} s`);
      return;
    }
    case "tags": {
      const [sub, file] = args;
      if (sub === "fold-titles") {
        return withManifest((m) => {
          console.log(`folded ${foldTitles(m)} titles`);
        });
      }
      if (file === undefined || (sub !== "export" && sub !== "import")) {
        throw new Error("usage: tags export|import <file> | tags fold-titles");
      }
      if (sub === "export") {
        await writeFile(file, exportRows(await loadManifest(manifestPath), metaDir(paths)), "utf8");
        return;
      }
      return withManifest(async (m) => {
        const { updated, unknown, rejected } = importRows(m, await readFile(file, "utf8"));
        console.log(`updated ${updated}, ${unknown.length} unknown ids, ${rejected.length} rejected fields`);
        for (const id of unknown) console.error(`unknown id ${id}`);
        for (const r of rejected) console.error(`rejected ${r.id} ${r.key}: ${r.reason}`);
      });
    }
    case "analyse": {
      const jobs = jobCount();
      return withManifest(async (m, save) => {
        const templates = await loadTemplates(templatesDir(paths));
        const todo = selectTracks(m);
        let done = 0;
        let failures = 0;
        await withWorkers(jobs, (workers) =>
          pool(todo, jobs, async (t) => {
            try {
              const output = await workers.run(
                { kind: "analyse", track: t, force: values.force, detect: true },
                { paths, templates },
              );
              applyTrackOutput(t, output);
              const tape = TAPE_FLAGS.filter((flag) => t.flags.includes(flag));
              console.log(
                `[${++done}/${todo.length}] ${output.outcome}, ${output.analysis.events.length} events` +
                  `${tape.length === 0 ? "" : `, suggests cleanup for ${tape.join(", ")}`} ${t.raw}`,
              );
            } catch (error) {
              failures++;
              console.error(`[${++done}/${todo.length}] failed ${t.raw}: ${message(error)}`);
            }
            await save();
          }),
        );
        if (failures > 0) process.exitCode = 1;
      });
    }
    case "fingerprint": {
      const jobs = jobCount();
      const tracks: FingerprintTrack[] = [];
      let failures = 0;
      await withManifest(async (m, save) => {
        const templates = await loadTemplates(templatesDir(paths));
        const failed = new Set<string>();
        await pool(selectTracks(m), jobs, async (t) => {
          try {
            await analyseTrack(t, paths, templates);
          } catch (error) {
            failed.add(t.id);
            console.error(`analysis failed ${t.raw}: ${message(error)}`);
          }
          await save();
        });
        failures = failed.size;
        for (const t of m.tracks.filter((x) => x.excluded !== true)) {
          const analysis = t.analysis;
          if (analysis === undefined || failed.has(t.id)) {
            console.warn(`skipped ${t.raw}: no current analysis`);
            continue;
          }
          const current = await stamp(inputPath(t, paths)).catch(() => undefined);
          if (current !== analysis.inputStamp) {
            console.warn(`skipped ${t.raw}: analysis is stale, run analyse`);
            continue;
          }
          tracks.push(await fingerprintTrack(t, analysis));
        }
      });
      const options: MatchOptions = {
        onFailure: (a, b, error) => {
          failures++;
          console.error(`match failed ${a} ${b}: ${message(error)}`);
        },
      };
      if (values.id !== undefined) options.focus = values.id;
      const matches = await matchTracks(tracks, (t) => nativeFeatures(t.input, t.trim), options);
      await saveMatches(matchesFile(paths.out), { at: new Date().toISOString(), matches });
      const same = matches.filter((x) => x.same).length;
      console.log(
        `${tracks.length} fingerprints, ${matches.length} candidate pairs, ${same} same-recording hints`,
      );
      if (failures > 0) process.exitCode = 1;
      return;
    }
    case "build": {
      const jobs = jobCount();
      return withManifest(async (m, save) => {
        assignPaths(m);
        const templates = await loadTemplates(templatesDir(paths));
        for (const name of templates.skipped)
          console.warn(`warning: template ${name} is corrupt and was skipped`);
        const todo = selectTracks(m);
        let done = 0;
        let failures = 0;
        // Model stages share one lane across the pool's threads; builds keep the pool's parallelism.
        const lane = new ModelLane();
        const halted = await interruptible(async (signal) => {
          await withWorkers(jobs, (workers) =>
            pool(todo, jobs, async (t) => {
              if (signal.aborted) return;
              try {
                if (await stagesPending(t, { paths })) {
                  const staged = await lane.run(() =>
                    workers.run(
                      { kind: "stages", track: t, force: false },
                      { paths, templates },
                      warn,
                      showProgress,
                      signal,
                    ),
                  );
                  applyTrackOutput(t, staged);
                }
                allocatePath(m, t);
                const output = await workers.run(
                  { kind: "build", track: t, ledger: { ...m.paths }, force: values.force },
                  { paths, templates },
                  warn,
                  undefined,
                  signal,
                );
                applyTrackOutput(t, output);
                delete t.buildError;
                console.log(`[${++done}/${todo.length}] ${output.outcome} ${t.result?.output ?? t.raw}`);
              } catch (error) {
                if (error instanceof TrackJobError && error.partial !== undefined)
                  applyTrackOutput(t, error.partial);
                if (stopped(signal)) {
                  console.error(`[${++done}/${todo.length}] stopped ${t.raw}`);
                } else {
                  failures++;
                  t.buildError = message(error);
                  console.error(`[${++done}/${todo.length}] failed ${t.raw}: ${t.buildError}`);
                }
              }
              await save();
            }),
          );
          return signal.aborted;
        });
        if (halted) return;
        for (const removed of await pruneStale(m, paths)) console.log(`removed stale ${removed}`);
        for (const removed of await pruneStages(m, paths.out)) console.log(`removed stale ${removed}`);
        if (failures > 0) process.exitCode = 1;
      });
    }
    case "groups": {
      const m = await loadManifest(manifestPath);
      const file = await loadMatches(matchesFile(paths.out));
      const groups = buildGroups(m, file?.matches ?? []);
      process.stdout.write(formatGroups(groups, m));
      const same = groups.filter((g) => g.sameRecording).length;
      const when = file === undefined ? "never fingerprinted; run fingerprint" : `fingerprinted ${file.at}`;
      console.log(`${groups.length} groups, ${same} unresolved, ${when}`);
      return;
    }
    case "drop": {
      const [id] = args;
      if (id === undefined) {
        throw new Error("usage: drop <id> [--keep <id>] [--take <tag,tag>] [--retain <tag,tag>]");
      }
      const resolution = { take: tagKeys("take", values.take), retain: tagKeys("retain", values.retain) };
      return withManifest(async (m) => {
        const drop = findTrack(m, id);
        const keepId = values.keep ?? (await defaultKeep(m, id));
        const keep = keepId === undefined ? undefined : findTrack(m, keepId);
        try {
          dropTrack(m, drop, keep, resolution);
        } catch (error) {
          if (!(error instanceof DropConflictError)) throw error;
          const keys = error.conflicts.map((c) => c.key).join(",");
          throw new Error(
            `${error.message}\nnot covered: ${keys}; add each to --take (dropped value) or --retain (kept value)`,
            { cause: error },
          );
        }
        console.log(keep === undefined ? `dropped ${id}` : `dropped ${id}; tags merged onto ${keep.id}`);
      });
    }
    case "undrop": {
      const [id] = args;
      if (id === undefined) throw new Error("usage: undrop <id>");
      return withManifest((m) => {
        undropTrack(m, findTrack(m, id));
        console.log(`restored ${id}; build to write its output again`);
      });
    }
    case "edit": {
      const [id, sub, ...rest] = args;
      if (id === undefined) throw new Error(EDIT_USAGE);
      const change = editCommand(sub, rest);
      return withManifest((m) => {
        const track = findTrack(m, id);
        for (const lost of applyEdit(track, change)) {
          const at = lost.startSec === undefined ? "" : ` at ${lost.startSec.toFixed(2)} s`;
          console.warn(
            `dropped ${lost.kind} ${lost.eventId}${at}: no event starts within ${REMAP_WITHIN_SEC} s of it`,
          );
        }
        process.stdout.write(formatTrack(track));
      });
    }
    case "label": {
      const [id, ...words] = args;
      if (id === undefined) throw new Error("usage: label <id> [text]; no text clears the label");
      return withManifest((m) => {
        const track = findTrack(m, id);
        setVersionLabel(m, track, words.join(" "));
        console.log(track.versionLabel === undefined ? `cleared the label on ${id}` : `labelled ${id}`);
      });
    }
    case "show": {
      const [id] = args;
      if (id === undefined) throw new Error("usage: show <id>");
      process.stdout.write(formatTrack(findTrack(await loadManifest(manifestPath), id)));
      return;
    }
    case "stages": {
      const [sub, id, ...tokens] = args;
      if (sub === "run") {
        const until = values.stage;
        if (until !== undefined && !isAudioStageName(until)) {
          throw new Error(`--stage must be an audio stage, got ${until}`);
        }
        return withManifest(async (m, save) => {
          const templates = await loadTemplates(templatesDir(paths));
          let failures = 0;
          // One worker: model stages run one track at a time anyway.
          await interruptible((signal) =>
            withWorkers(1, async (workers) => {
              for (const t of selectTracks(m)) {
                if (signal.aborted) return;
                try {
                  const job = { kind: "stages" as const, track: t, force: values.force };
                  const output = await workers.run(
                    until === undefined ? job : { ...job, until },
                    { paths, templates },
                    warn,
                    showProgress,
                    signal,
                  );
                  applyTrackOutput(t, output);
                  console.log(`${t.id} ${effectiveStageFile(t, AUDIO_STAGES) ?? "no audio stage applied"}`);
                } catch (error) {
                  if (error instanceof TrackJobError && error.partial !== undefined)
                    applyTrackOutput(t, error.partial);
                  if (stopped(signal)) console.error(`${t.id} stopped`);
                  else {
                    failures++;
                    console.error(`${t.id} failed: ${message(error)}`);
                  }
                }
                const stageErrors = stageFailures(t);
                for (const line of stageErrors) console.error(`${t.id} ${line}`);
                if (stageErrors.length > 0) failures++;
                await save();
              }
            }),
          );
          if (failures > 0 && process.exitCode === undefined) process.exitCode = 1;
        });
      }
      if (sub !== "set" || id === undefined || tokens.length === 0) throw new Error(STAGES_USAGE);
      return withManifest((m) => {
        const track = findTrack(m, id);
        const changed = applyStageSettings(track, tokens);
        console.log(`${changed ? "updated" : "unchanged"} ${id}: ${formatStages(track)}`);
        if (track.stages.cleanup) console.warn(CLEANUP_WARNING);
        if (track.stages.denoise) console.warn(DENOISE_WARNING);
      });
    }
    case "maqam": {
      const [sub, verb, file] = args;
      if (sub === "labels" && verb === "export" && file !== undefined) return exportLabels(file);
      if (sub === "eval" && values.labels !== undefined) return evalLabels(values.labels);
      throw new Error(MAQAM_USAGE);
    }
    case "trial": {
      const [kind, sub] = args;
      if (kind !== "split" || sub !== "export") throw new Error(TRIAL_USAGE);
      const ids = (values.ids ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      if (ids.length === 0)
        throw new Error("--ids is required: the crowd recordings to try, comma-separated");
      if (ids.length < TRIAL_MIN_TRACKS) {
        console.warn(`the trial is judged on ${TRIAL_MIN_TRACKS} recordings; ${ids.length} given`);
      }
      const m = await loadManifest(manifestPath);
      const entries = await exportTrial(
        ids.map((id) => findTrack(m, id)),
        paths,
        parseAt(values.at),
      );
      for (const e of entries) console.log(`${e.id} from ${e.startSec} s -> ${e.file}`);
      console.log(
        [
          "",
          "For each excerpt: import it into the Spectra Peel PWA, run People with the voice count you hear,",
          "raise the lead's layer about +6 dB against the rest and compare with the original.",
          "Then say go or no-go for the singer-split stage.",
        ].join("\n"),
      );
      return;
    }
    case "models": {
      const [sub, ...rest] = args;
      const dirs = modelDirs(paths.out);
      if (sub === "status") {
        for (const s of await modelStatus(dirs)) {
          const state = !s.cached
            ? "not cached"
            : s.hashOk === true
              ? "cached, hash ok"
              : "cached, HASH MISMATCH";
          console.log(
            `${s.id.padEnd(22)} ${state.padEnd(22)} ${(s.bytes / 1e6).toFixed(1).padStart(6)} MB  ${s.source}`,
          );
        }
        return;
      }
      if (sub === "fetch") {
        const ids = rest.length > 0 ? rest : neededModels(await loadManifest(manifestPath));
        if (ids.length === 0) console.log("no enabled stage needs a model");
        for (const id of ids) {
          if (!isModelId(id)) throw new Error(`unknown model ${id}`);
          console.log(`ok ${id} ${await ensureModel(id, dirs)}`);
        }
        return;
      }
      if (sub === "add") {
        const [id, file] = rest;
        if (id === undefined || file === undefined || !isModelId(id)) throw new Error(MODELS_USAGE);
        console.log(`added ${id}: ${await addModel(id, resolve(file), dirs)}`);
        return;
      }
      throw new Error(MODELS_USAGE);
    }
    case "status": {
      const m = await loadManifest(manifestPath);
      console.table({
        tracks: m.tracks.length,
        dropped: count(m, (t) => t.excluded === true),
        built: count(m, (t) => t.result !== undefined && t.excluded !== true),
        "build failed": count(m, (t) => t.buildError !== undefined),
        analysed: count(m, (t) => t.analysis !== undefined),
        "with events": count(m, (t) => (t.analysis?.events.length ?? 0) > 0),
        edited: count(m, (t) => t.edits !== undefined),
        "leveller on": count(m, (t) => t.stages.leveller),
        "edits-stale": count(m, (t) => t.flags.includes("edits-stale")),
        downloaded: count(m, (t) => t.download?.status === "used"),
        "length-mismatch": count(m, (t) => t.flags.includes("length-mismatch")),
        "download-failed": count(m, (t) => t.flags.includes("download-failed")),
        "meta-failed": count(m, (t) => t.flags.includes("meta-failed")),
        limited: count(m, (t) => t.flags.includes("limited")),
        "loudness-capped": count(m, (t) => t.flags.includes("loudness-capped")),
        "peak-over": count(m, (t) => t.flags.includes("peak-over")),
        "stage-failed": count(m, (t) => t.flags.includes("stage-failed")),
        "stages-unavailable": count(m, (t) => t.flags.includes("stages-unavailable")),
        ...Object.fromEntries(TAPE_FLAGS.map((flag) => [flag, count(m, (t) => t.flags.includes(flag))])),
        silent: count(m, (t) => t.flags.includes("silent")),
        trimmed: count(m, (t) => {
          if (t.result === undefined) return false;
          const duration = inputDuration(t);
          return t.result.trim.startSec > 0 || t.result.trim.endSec < duration - 0.01;
        }),
        "no title": count(m, (t) => t.tags.title === undefined),
      });
      const events: Record<string, Record<string, number>> = {};
      for (const t of m.tracks) {
        for (const e of t.analysis?.events ?? []) {
          const row = (events[e.kind] ??= {});
          row[e.position] = (row[e.position] ?? 0) + 1;
        }
      }
      if (Object.keys(events).length > 0) console.table(events);
      return;
    }
    case undefined:
    default:
      throw new Error(USAGE);
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}

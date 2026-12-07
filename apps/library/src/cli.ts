import { access, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  analyseTrack,
  binDir,
  buildTrack,
  foldersOverlap,
  inputPath,
  metaDir,
  pool,
  pruneStale,
  sourcesDir,
  stamp,
  templatesDir,
  type BuildContext,
  type Paths,
} from "./build";
import { CHIME_RATE, loadTemplates, saveTemplate } from "./chime";
import { downloadTrack, fetchTrackMeta, isFetchableUrl, tracksToDownload } from "./download";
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
import { buildGroups, formatGroups } from "./groups";
import { assignPaths } from "./ledger";
import { acquireLock, withLock } from "./lock";
import { loadManifest, saveManifest, type Analysis, type Manifest, type Track } from "./manifest";
import { scan } from "./scan";
import { exportRows, foldTitles, importRows } from "./tagsio";
import { ensureYtDlp, updateYtDlp } from "./ytdlp";

const USAGE =
  "commands: scan, download, meta [--force], template add, tags export|import|fold-titles, analyse, fingerprint, " +
  "groups, build, status";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    raw: { type: "string", default: ".library" },
    out: { type: "string", default: ".library-out" },
    jobs: { type: "string", default: "4" },
    id: { type: "string" },
    force: { type: "boolean", default: false },
    retry: { type: "boolean", default: false },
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

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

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

async function withManifest(work: (m: Manifest, save: () => Promise<void>) => Promise<void>): Promise<void> {
  const lock = await acquireLock(lockPath, "cli");
  await withLock(lock, async () => {
    const manifest = await loadManifest(manifestPath);
    await work(manifest, () => saveManifest(manifestPath, manifest));
    await saveManifest(manifestPath, manifest);
  });
}

function count(m: Manifest, pred: (t: Track) => boolean): number {
  return m.tracks.filter(pred).length;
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
          return Promise.resolve();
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
        await pool(todo, jobs, async (t) => {
          try {
            const before = t.analysis;
            const analysis = await analyseTrack(t, paths, templates, values.force);
            const outcome = analysis === before ? "unchanged" : "analysed";
            console.log(`[${++done}/${todo.length}] ${outcome}, ${analysis.events.length} events ${t.raw}`);
          } catch (error) {
            failures++;
            console.error(`[${++done}/${todo.length}] failed ${t.raw}: ${message(error)}`);
          }
          await save();
        });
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
        const ctx: BuildContext = { manifest: m, paths, templates, log: (line) => console.warn(line) };
        let done = 0;
        let failures = 0;
        await pool(todo, jobs, async (t) => {
          try {
            const outcome = await buildTrack(t, ctx, values.force);
            delete t.buildError;
            console.log(`[${++done}/${todo.length}] ${outcome} ${t.result?.output ?? t.raw}`);
          } catch (error) {
            failures++;
            t.buildError = message(error);
            console.error(`[${++done}/${todo.length}] failed ${t.raw}: ${t.buildError}`);
          }
          await save();
        });
        for (const removed of await pruneStale(m, paths)) console.log(`removed stale ${removed}`);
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
    case "status": {
      const m = await loadManifest(manifestPath);
      console.table({
        tracks: m.tracks.length,
        built: count(m, (t) => t.result !== undefined),
        downloaded: count(m, (t) => t.download?.status === "used"),
        "length-mismatch": count(m, (t) => t.flags.includes("length-mismatch")),
        "download-failed": count(m, (t) => t.flags.includes("download-failed")),
        "meta-failed": count(m, (t) => t.flags.includes("meta-failed")),
        "loudness-capped": count(m, (t) => t.flags.includes("loudness-capped")),
        silent: count(m, (t) => t.flags.includes("silent")),
        trimmed: count(m, (t) => {
          if (t.result === undefined) return false;
          const duration = t.download?.status === "used" ? t.download.durationSec : t.info.durationSec;
          return t.result.trim.startSec > 0 || t.result.trim.endSec < duration - 0.01;
        }),
        "no title": count(m, (t) => t.tags.title === undefined),
      });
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

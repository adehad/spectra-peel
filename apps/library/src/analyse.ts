import { mkdir, open, readdir, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { LoudnessMeter, Resampler } from "@spectra-peel/engine";
import { CHIME_RATE } from "./chime";
import { EVENT_WINDOW_SEC, findEvents } from "./events";
import { PCM_RATE, streamPcm, type Trim } from "./ffmpeg";
import { CoarseFingerprinter } from "./fingerprint";
import type { Analysis } from "./manifest";
import { PEAKS_VERSION, PeaksBuilder, peaksVersion, serializePeaks, type Peaks } from "./peaks";
import { renameReplacing } from "./replace";

export interface AnalyseRequest {
  id: string;
  input: string;
  inputStamp: string;
  durationSec: number;
  /** The chime-trimmed region that loudness, events and the fingerprint cover. */
  trim: Trim;
  trimKey: string;
  /** Output root; files go under its `analysis/` folder. */
  outDir: string;
  targetLufs: number;
  ceilingDbtp: number;
}

export const fingerprintFile = (id: string): string => `analysis/${id}.fp.f32`;
export const peaksFile = (id: string): string => `analysis/${id}.peaks.bin`;
const outputPeaksPrefix = (id: string): string => `${id}.out-`;
export const outputPeaksFile = (id: string, key: string): string =>
  `analysis/${outputPeaksPrefix(id)}${key}.peaks.bin`;

const CHANNELS = 2;

/** Whether `path` holds peaks in the current format; false when it is missing or older. */
export async function peaksCurrent(path: string): Promise<boolean> {
  let file;
  try {
    file = await open(path, "r");
  } catch {
    return false;
  }
  try {
    const head = new ArrayBuffer(8);
    const { bytesRead } = await file.read(new Uint8Array(head), 0, 8, 0);
    return bytesRead === 8 && peaksVersion(head) === PEAKS_VERSION;
  } finally {
    await file.close();
  }
}

/** Writes every file to a temporary sibling first, then renames them in order; a failure removes the temporaries. */
async function writeAtomically(files: readonly (readonly [string, Uint8Array])[]): Promise<void> {
  const temps = files.map(([path]) => `${path}.${process.pid}.tmp`);
  try {
    for (const [i, [, bytes]] of files.entries()) await writeFile(temps[i] ?? "", bytes);
    for (const [i, [path]] of files.entries()) await renameReplacing(temps[i] ?? "", path);
  } catch (error) {
    await Promise.all(temps.map((temp) => rm(temp, { force: true })));
    throw error;
  }
}

/** Writes one build's output peaks and removes the track's others, so it keeps only its current build's. */
export async function saveOutputPeaks(outDir: string, id: string, key: string, peaks: Peaks): Promise<void> {
  const file = join(outDir, outputPeaksFile(id, key));
  const dir = join(outDir, "analysis");
  await mkdir(dir, { recursive: true });
  await writeAtomically([[file, new Uint8Array(serializePeaks(peaks))]]);
  for (const name of await readdir(dir)) {
    if (name.startsWith(outputPeaksPrefix(id)) && name !== basename(file))
      await rm(join(dir, name), { force: true });
  }
}

/** One decode of the whole input. Waveform peaks cover all of it; everything else covers only `trim`. */
export async function analyseInput(req: AnalyseRequest): Promise<Analysis> {
  const startFrame = Math.round(req.trim.startSec * PCM_RATE);
  const endFrame = Math.round(req.trim.endSec * PCM_RATE);
  const windowFrames = Math.round(EVENT_WINDOW_SEC * PCM_RATE);
  const meter = new LoudnessMeter(PCM_RATE, CHANNELS);
  const peaks = new PeaksBuilder(PCM_RATE);
  const resampler = new Resampler(PCM_RATE, CHIME_RATE);
  const fingerprint = new CoarseFingerprinter();
  const windowPeaksDb: number[] = [];
  let windowFill = 0;
  let at = 0;
  const closeWindow = (): void => {
    windowPeaksDb.push(20 * Math.log10(meter.peakSinceReset()));
    meter.resetPeak();
    windowFill = 0;
  };

  await streamPcm(req.input, { startSec: 0, endSec: Infinity }, CHANNELS, PCM_RATE, (planes) => {
    const n = planes[0]?.length ?? 0;
    peaks.push(planes);
    const from = Math.max(0, startFrame - at);
    const to = Math.min(n, endFrame - at);
    at += n;
    if (to <= from) return;
    const region = planes.map((p) => p.subarray(from, to));
    const [left, right] = region;
    if (left !== undefined && right !== undefined) {
      fingerprint.push(resampler.push(Float32Array.from(left, (v, i) => (v + (right[i] ?? 0)) / 2)));
    }
    const length = to - from;
    for (let i = 0; i < length;) {
      const take = Math.min(windowFrames - windowFill, length - i);
      meter.push(region.map((p) => p.subarray(i, i + take)));
      windowFill += take;
      i += take;
      if (windowFill === windowFrames) closeWindow();
    }
  });
  if (windowFill > 0) closeWindow();
  fingerprint.push(resampler.finish());

  const loudness = meter.result();
  const integratedLufs = Number.isFinite(loudness.integrated) ? loudness.integrated : null;
  const events =
    integratedLufs === null
      ? []
      : findEvents(windowPeaksDb, {
          trim: req.trim,
          wantedGainDb: req.targetLufs - integratedLufs,
          ceilingDbtp: req.ceilingDbtp,
          inputStamp: req.inputStamp,
        });
  const coarse = fingerprint.finish();
  await mkdir(join(req.outDir, "analysis"), { recursive: true });
  await writeAtomically([
    [join(req.outDir, peaksFile(req.id)), new Uint8Array(serializePeaks(peaks.finish()))],
    [
      join(req.outDir, fingerprintFile(req.id)),
      new Uint8Array(coarse.buffer, coarse.byteOffset, coarse.byteLength),
    ],
  ]);
  return {
    inputStamp: req.inputStamp,
    trimKey: req.trimKey,
    trim: req.trim,
    integratedLufs,
    truePeakDbtp: Number.isFinite(loudness.truePeak) ? loudness.truePeak : null,
    events,
    fingerprint: fingerprintFile(req.id),
  };
}

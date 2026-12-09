import { createHash } from "node:crypto";
import { inputPath, type Paths } from "./build";
import { streamPcm } from "./ffmpeg";
import { MAQAM_FAMILIES, type Manifest, type MaqamFamily, type TonicCandidate, type Track } from "./manifest";
import { analysePitch } from "./maqam";
import { PITCH_RATE, PitchTracker } from "./pitch";

/** Labelled tracks the gate needs; the export offers more, so the user can skip tracks they cannot name. */
export const LABEL_COUNT = 30;
export const LABEL_EXPORT_COUNT = 40;
const HEADER = ["id", "collection", "title", "performer", "family"];

export interface LabelledSample {
  id: string;
  family: MaqamFamily;
  histogram: Float64Array;
  tonics: TonicCandidate[];
}

const spread = (t: Track): string => createHash("sha256").update(t.id).digest("hex");

/** A fixed pseudo-random spread of analysed, kept tracks: the same tracks on every run. */
export function pickLabelTracks(tracks: readonly Track[], count = LABEL_EXPORT_COUNT): Track[] {
  return tracks
    .filter((t) => t.excluded !== true && t.analysis !== undefined)
    .map((t) => ({ t, key: spread(t) }))
    .toSorted((a, b) => (a.key < b.key ? -1 : Number(a.key > b.key)))
    .slice(0, count)
    .map(({ t }) => t);
}

const cell = (value: string): string => (/[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value);

/** One row per track with an empty family column, and nothing about any estimate. */
export function labelsCsv(tracks: readonly Track[]): string {
  const rows = tracks.map((t) => [
    t.id,
    t.tags.collection?.value ?? "",
    t.tags.title?.value ?? t.tags.titleArabic?.value ?? "",
    t.tags.performer?.value ?? "",
    "",
  ]);
  return `${[HEADER, ...rows].map((r) => r.map(cell).join(",")).join("\n")}\n`;
}

function splitRow(line: string): string[] {
  const cells: string[] = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line.charAt(i);
    if (quoted && ch === '"' && line.charAt(i + 1) === '"') {
      current += '"';
      i++;
    } else if (ch === '"') {
      quoted = !quoted;
    } else if (ch === "," && !quoted) {
      cells.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  cells.push(current);
  return cells;
}

/** Reads the filled-in file. A blank family is a track the user skipped; an unknown name is a problem. */
export function parseLabels(text: string): { labels: Map<string, MaqamFamily>; problems: string[] } {
  const lines = text
    .replace(/^﻿/, "")
    .split(/\r?\n/)
    .filter((l) => l.trim() !== "");
  const header = splitRow(lines[0] ?? "").map((h) => h.trim().toLowerCase());
  const idAt = header.indexOf("id");
  const familyAt = header.indexOf("family");
  if (idAt < 0 || familyAt < 0) throw new Error("the labels file needs id and family columns");
  const labels = new Map<string, MaqamFamily>();
  const problems: string[] = [];
  for (const line of lines.slice(1)) {
    const cells = splitRow(line);
    const id = (cells[idAt] ?? "").trim();
    const given = (cells[familyAt] ?? "").trim();
    if (id === "" || given === "") continue;
    const family = MAQAM_FAMILIES.find((f) => f.toLowerCase() === given.toLowerCase());
    if (family === undefined) problems.push(`${id}: "${given}" is not one of ${MAQAM_FAMILIES.join(", ")}`);
    else labels.set(id, family);
  }
  return { labels, problems };
}

/**
 * Streams each labelled track's chime-trimmed input through the pitch tracker and analyses it as the
 * estimator does. Streaming keeps memory to the per-frame pitch arrays, whatever the track's length.
 */
export async function labelledSamples(
  manifest: Manifest,
  labels: ReadonlyMap<string, MaqamFamily>,
  paths: Paths,
): Promise<{ samples: LabelledSample[]; skipped: string[] }> {
  const samples: LabelledSample[] = [];
  const skipped: string[] = [];
  for (const [id, family] of labels) {
    const track = manifest.tracks.find((t) => t.id === id);
    const trim = track?.analysis?.trim;
    if (track === undefined || trim === undefined) {
      skipped.push(`${id}: ${track === undefined ? "no such track" : "not analysed; run analyse first"}`);
      continue;
    }
    const tracker = new PitchTracker();
    await streamPcm(inputPath(track, paths), trim, 1, PITCH_RATE, ([mono]) => {
      if (mono !== undefined) tracker.push(mono);
    });
    const { histogram, tonics } = analysePitch(tracker.finish());
    samples.push({ id, family, histogram, tonics });
  }
  return { samples, skipped };
}

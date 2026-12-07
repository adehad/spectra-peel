/** Builds one synthetic ducked track through the CLI under Bun, where `encodeOpusFromPcm` runs for real. */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { libraryDir } from "../build";
import { decodeMono } from "../ffmpeg";
import { loadManifest, saveManifest } from "../manifest";
import { writeAudio } from "./audio";
import { removeTemp } from "./temp";

const RATE = 48_000;
const root = mkdtempSync(join(tmpdir(), "library-bun-smoke-"));
const raw = join(root, "raw");
const out = join(root, "out");
const manifestPath = join(out, "manifest.json");

function cli(...args: string[]): void {
  const result = spawnSync("bun", ["run", "library", ...args, "--raw", raw, "--out", out], {
    stdio: "inherit",
  });
  if (result.status !== 0) throw new Error(`bun run library ${args.join(" ")} exited with ${result.status}`);
}

async function rmsDb(file: string, from: number, to: number): Promise<number> {
  const pcm = await decodeMono(file, from, to - from, RATE);
  let sum = 0;
  for (const v of pcm) sum += v * v;
  return 10 * Math.log10(sum / pcm.length);
}

/** A quiet 300 Hz tone with a loud 1 kHz blip from 3.0 s to 3.1 s. */
function synth(): Float32Array {
  return Float32Array.from({ length: 6 * RATE }, (_, i) => {
    const t = i / RATE;
    const blip = t >= 3 && t < 3.1 ? 0.5 * Math.sin(2 * Math.PI * 1000 * t) : 0;
    return 0.05 * Math.sin(2 * Math.PI * 300 * t) + blip;
  });
}

try {
  mkdirSync(join(raw, "Dhikr", "D"), { recursive: true });
  const input = join(raw, "Dhikr", "D", "01 Duck.wav");
  writeAudio(input, synth(), RATE);
  cli("scan");
  cli("analyse");
  const manifest = await loadManifest(manifestPath);
  const track = manifest.tracks[0];
  if (track?.analysis === undefined) throw new Error("analyse left no analysis");
  track.stages.loudness = false;
  track.edits = {
    inputStamp: track.analysis.inputStamp,
    ducks: [{ eventId: "manual", startSec: 2.95, endSec: 3.15, gainDb: -10 }],
    ignored: [],
  };
  await saveManifest(manifestPath, manifest);
  cli("build", "--id", track.id);
  const built = (await loadManifest(manifestPath)).tracks[0]?.result?.output;
  if (built === undefined) throw new Error("build recorded no output");
  const output = join(libraryDir({ raw, out }), built);
  if (!existsSync(output)) throw new Error(`no output at ${output}`);
  const ducked = (await rmsDb(input, 3, 3.1)) - (await rmsDb(output, 3, 3.1));
  const untouched = Math.abs((await rmsDb(input, 1, 2)) - (await rmsDb(output, 1, 2)));
  if (ducked < 8) throw new Error(`the ducked window is ${ducked.toFixed(1)} dB quieter, expected about 10`);
  if (untouched > 0.5) throw new Error(`the rest moved by ${untouched.toFixed(1)} dB, expected under 0.5`);
  console.log(`bun smoke passed: ducked window ${ducked.toFixed(1)} dB quieter`);
} finally {
  await removeTemp(root);
}

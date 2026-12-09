import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { FFMPEG } from "../bins";
import { analyseTrack, type LoadedTemplates, type Paths } from "../build";
import { newManifest, saveManifest, type Manifest, type Track } from "../manifest";
import { scan } from "../scan";

export const NO_TEMPLATES: LoadedTemplates = { names: [], pcm: [], templates: [], skipped: [] };

export const FIXTURE_RAW = {
  plain: "Dhikr/Breezes/01 One.mp3",
  clicky: "Dhikr/Breezes/02 Clicky.mp3",
  arabic: "Dhikr/Breezes/03 بفاطمة.mp3",
  copyA: "Dhikr/Nasiri.mp3",
  copyB: "Dhikr/Nasiri [AbCdEf12].mp3",
} as const;

export interface Fixture {
  paths: Paths;
  ids: Record<keyof typeof FIXTURE_RAW, string>;
}

const MP3 = ["-c:a", "libmp3lame", "-b:a", "128k"];
const ARTIST = ["-metadata", "artist=Al-Maqasid"];
const CLICK = "0.05*sin(2*PI*300*t)+if(between(t,12,12.1),0.5*sin(2*PI*1000*t),0)";

function tone(raw: string, relative: string, source: string, extra: readonly string[]): void {
  const file = join(raw, relative);
  mkdirSync(dirname(file), { recursive: true });
  execFileSync(FFMPEG, ["-v", "error", "-y", "-f", "lavfi", "-i", source, ...extra, ...MP3, file]);
}

function byRaw(m: Manifest, raw: string): Track {
  const track = m.tracks.find((t) => t.raw === raw);
  if (track === undefined) throw new Error(`fixture has no track ${raw}`);
  return track;
}

/**
 * Five short tracks: a plain one with a channel, one with a loud click in the middle, one with an Arabic
 * title, and two copies of one recording 1 s apart. Tags mix estimated, source and confirmed values. Every
 * track is analysed, so peaks and events exist.
 */
export async function makeFixture(root: string): Promise<Fixture> {
  const paths = { raw: join(root, "raw"), out: join(root, "out") };
  tone(paths.raw, FIXTURE_RAW.plain, "sine=frequency=440:duration=6", ["-af", "volume=-20dB", ...ARTIST]);
  tone(paths.raw, FIXTURE_RAW.clicky, `aevalsrc='${CLICK}|${CLICK}':s=48000:d=24`, []);
  tone(paths.raw, FIXTURE_RAW.arabic, "sine=frequency=330:duration=6", ["-af", "volume=-18dB"]);
  tone(paths.raw, FIXTURE_RAW.copyA, "sine=frequency=550:duration=8", ["-af", "volume=-22dB", ...ARTIST]);
  tone(paths.raw, FIXTURE_RAW.copyB, "sine=frequency=550:duration=8", [
    "-af",
    "adelay=1000|1000,volume=-22dB",
    ...ARTIST,
  ]);

  const manifest = newManifest();
  const { failed } = await scan(paths.raw, manifest);
  if (failed.length > 0) throw new Error(`fixture scan failed: ${failed.map((f) => f.message).join("; ")}`);
  const plain = byRaw(manifest, FIXTURE_RAW.plain);
  const clicky = byRaw(manifest, FIXTURE_RAW.clicky);
  const arabic = byRaw(manifest, FIXTURE_RAW.arabic);
  const copyA = byRaw(manifest, FIXTURE_RAW.copyA);
  const copyB = byRaw(manifest, FIXTURE_RAW.copyB);
  plain.tags.performer = { value: "Breezes Of The Elect", status: "estimated", confidence: 0.6 };
  clicky.tags.genre = { value: "Qasida", status: "estimated" };
  plain.channel = "Some Channel";
  arabic.tags.title = { value: "Bi Fatima", status: "estimated" };
  copyA.tags.performer = { value: "Al-Maqasid", status: "confirmed" };
  copyB.tags.poet = { value: "Imam al-Haddad", status: "confirmed" };
  for (const track of manifest.tracks) await analyseTrack(track, paths, NO_TEMPLATES);

  await saveManifest(join(paths.out, "manifest.json"), manifest);
  return {
    paths,
    ids: { plain: plain.id, clicky: clicky.id, arabic: arabic.id, copyA: copyA.id, copyB: copyB.id },
  };
}

/** A private copy of the output folder, so a test can write without affecting the others. */
export function copyOut(fixture: Fixture, out: string): Paths {
  cpSync(fixture.paths.out, out, { recursive: true });
  return { raw: fixture.paths.raw, out };
}

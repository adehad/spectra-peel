/**
 * Prints the fingerprint scores of labelled pairs from the real library, and whether the thresholds in
 * `fingerprint.ts` classify each pair as labelled. Reads `.library/` and the manifest without writing to
 * either; fingerprints go to a temporary folder. Run from the repo root. Exits 1 when a pair is misclassified.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { analyseInput } from "./analyse";
import { inputPath, templatesDir } from "./build";
import { detectTrim, loadTemplates } from "./chime";
import { probe, type Trim } from "./ffmpeg";
import { ENCODE_HEADROOM_DB, LOUDNESS_TARGET, TRUE_PEAK_CEILING } from "./targets";
import {
  CANDIDATE_THRESHOLD,
  MIN_OVERLAP,
  SAME_THRESHOLD,
  candidateScore,
  judgePair,
  nativeFeatures,
  readFingerprint,
  type FingerprintTrack,
} from "./fingerprint";
import { loadManifest } from "./manifest";

interface Side {
  id: string;
  file: "input" | "raw";
}

interface LabelledPair {
  label: "same" | "different";
  note: string;
  a: Side;
  b: Side;
}

const input = (id: string): Side => ({ id, file: "input" });
const raw = (id: string): Side => ({ id, file: "raw" });

const PAIRS: readonly LabelledPair[] = [
  {
    label: "same",
    note: "Hadrat Dhikr, Mansour Zaitar, two 954 s copies",
    a: input("560ae6daf11b"),
    b: input("9343a99f6adf"),
  },
  {
    label: "same",
    note: "Sallu 'ala al-Nur Ahmad, Al-Maqasid, 376.7 s and 377.1 s",
    a: input("859e1bcd5cfb"),
    b: input("f84548e9e58b"),
  },
  {
    label: "same",
    note: "Tala' al-Badru, Al-Maqasid 274 s, raw and re-download",
    a: raw("674491a51269"),
    b: input("674491a51269"),
  },
  {
    label: "same",
    note: "Tala' al-Badru, Al-Maqasid 338 s, raw and re-download",
    a: raw("c432278ec8f0"),
    b: input("c432278ec8f0"),
  },
  {
    label: "same",
    note: "Qasidat al-Burda chapter 3, raw and re-download",
    a: raw("915674364688"),
    b: input("915674364688"),
  },
  {
    label: "different",
    note: "Tala' al-Badru, Al-Maqasid, 274 s and 338 s",
    a: input("674491a51269"),
    b: input("c432278ec8f0"),
  },
  {
    label: "different",
    note: "Tala' al-Badru, Breezes of the Elect and Al-Maqasid",
    a: input("674491a51269"),
    b: input("ade54b1c6929"),
  },
  {
    label: "different",
    note: "Dala'il al-Khayrat Hizb 1, two reciters",
    a: input("3387f337c84e"),
    b: input("8f0d73613c8a"),
  },
  {
    label: "different",
    note: "Man Mithlu Ahmad, Breezes of the Elect and Al-Maqasid",
    a: input("09199b86707e"),
    b: input("b3c3a26178e8"),
  },
  {
    label: "different",
    note: "In Qila Zurtum, Breezes of the Elect and Al-Maqasid",
    a: input("893d3fc276df"),
    b: input("9fb204026553"),
  },
];

const paths = { raw: resolve(".library"), out: resolve(".library-out") };
const manifest = await loadManifest(join(paths.out, "manifest.json"));
const templates = await loadTemplates(templatesDir(paths));
const scratch = await mkdtemp(join(tmpdir(), "library-calibrate-"));

async function side(s: Side): Promise<FingerprintTrack> {
  const track = manifest.tracks.find((t) => t.id === s.id);
  if (track === undefined) throw new Error(`no track ${s.id}`);
  if (s.file === "raw" && track.download?.status !== "used") {
    throw new Error(`${s.id} has no re-download to compare its raw file with`);
  }
  const file = s.file === "raw" ? join(paths.raw, track.raw) : inputPath(track, paths);
  const { durationSec } = await probe(file);
  const trim: Trim = track.stages.chimeTrim
    ? await detectTrim(file, durationSec, templates.templates)
    : { startSec: 0, endSec: durationSec };
  const id = `${s.id}-${s.file}`;
  const analysis = await analyseInput({
    id,
    input: file,
    inputStamp: file,
    durationSec,
    trim,
    trimKey: "calibration",
    outDir: scratch,
    targetLufs: LOUDNESS_TARGET,
    ceilingDbtp: TRUE_PEAK_CEILING - ENCODE_HEADROOM_DB,
  });
  return {
    id,
    title: "",
    performer: "",
    input: file,
    trim,
    coarse: await readFingerprint(join(scratch, analysis.fingerprint)),
  };
}

interface Scores {
  coarse: number;
  score: number;
  overlap: number;
}

/** A same pair must be a candidate and a same-recording hint; a different pair must not be a hint. */
function classifiedAsLabelled(label: LabelledPair["label"], s: Scores): boolean {
  const hint = s.score >= SAME_THRESHOLD && s.overlap >= MIN_OVERLAP;
  return label === "same" ? s.coarse >= CANDIDATE_THRESHOLD && hint : !hint;
}

let misclassified = 0;
try {
  for (const pair of PAIRS) {
    const a = await side(pair.a);
    const b = await side(pair.b);
    const verdict = await judgePair(a, b, (t) => nativeFeatures(t.input, t.trim));
    const scores = {
      coarse: candidateScore(a.coarse, b.coarse),
      score: verdict.score,
      overlap: verdict.overlap,
    };
    const ok = classifiedAsLabelled(pair.label, scores);
    if (!ok) misclassified++;
    console.log(
      `${ok ? "ok          " : "MISCLASSIFIED"} ${pair.label.padEnd(9)} coarse ${scores.coarse.toFixed(3)}  score ${scores.score.toFixed(3)}  overlap ${scores.overlap.toFixed(3)}  offset ${verdict.offsetSec.toFixed(3)} s  ${pair.note}`,
    );
  }
} finally {
  await rm(scratch, { recursive: true, force: true });
}

console.log(
  `${PAIRS.length - misclassified} of ${PAIRS.length} labelled pairs classified as labelled at CANDIDATE_THRESHOLD ${CANDIDATE_THRESHOLD}, SAME_THRESHOLD ${SAME_THRESHOLD}, MIN_OVERLAP ${MIN_OVERLAP}`,
);
if (misclassified > 0) process.exitCode = 1;

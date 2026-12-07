import { describe, expect, it } from "vitest";
import type { Match, MatchReason } from "./fingerprint";
import { buildGroups, clusterPartners, formatGroups } from "./groups";
import { DEFAULT_STAGES, newManifest, type Track } from "./manifest";

const t = (id: string, title: string, extra: Partial<Track> = {}): Track => ({
  id,
  raw: `Dhikr/${id}.mp3`,
  category: "Dhikr",
  info: { codec: "mp3", sampleRate: 44_100, channels: 2, bitRate: 96_000, durationSec: 300 },
  tags: { title: { value: title, status: "source" }, performer: { value: "Al-Maqasid", status: "source" } },
  stages: { ...DEFAULT_STAGES },
  rev: 0,
  flags: [],
  ...extra,
});

const match = (a: string, b: string, same: boolean, reasons: MatchReason[] = ["name"]): Match => ({
  a,
  b,
  reasons,
  coarseScore: 0.85,
  score: same ? 0.97 : 0.4,
  offsetSec: same ? 1.25 : 0,
  overlap: 0.99,
  same,
});

describe("buildGroups", () => {
  it("joins candidates into groups and same-recording hints into clusters, hiding 'different' pairs", () => {
    const m = newManifest([
      t("a", "Tala"),
      t("b", "Tala"),
      t("c", "Tala"),
      t("d", "Nasiri"),
      t("e", "Nasiri"),
    ]);
    m.pairs.push({ a: "d", b: "e", verdict: "different" });
    const ab = match("a", "b", true);
    const bc = match("b", "c", false);
    expect(buildGroups(m, [ab, bc, match("d", "e", true)])).toEqual([
      {
        id: "a",
        ids: ["a", "b", "c"],
        clusters: [["a", "b"], ["c"]],
        sameRecording: true,
        matches: [ab, bc],
        conflicts: [],
      },
    ]);
  });

  it("puts same-recording groups first and counts a 'same' verdict as a cluster", () => {
    const m = newManifest([t("p", "X"), t("q", "X"), t("x", "Y"), t("y", "Y")]);
    m.pairs.push({ a: "p", b: "q", verdict: "same" });
    const xy = match("x", "y", false);
    expect(buildGroups(m, [xy])).toEqual([
      { id: "p", ids: ["p", "q"], clusters: [["p", "q"]], sameRecording: true, matches: [], conflicts: [] },
      {
        id: "x",
        ids: ["x", "y"],
        clusters: [["x"], ["y"]],
        sameRecording: false,
        matches: [xy],
        conflicts: [],
      },
    ]);
  });

  it("chains same-recording hints into one cluster, and a 'different' verdict leaves the track out", () => {
    const m = newManifest([t("a", "T"), t("b", "T"), t("c", "T")]);
    const ab = match("a", "b", true);
    const bc = match("b", "c", true);
    expect(buildGroups(m, [ab, bc])).toEqual([
      {
        id: "a",
        ids: ["a", "b", "c"],
        clusters: [["a", "b", "c"]],
        sameRecording: true,
        matches: [ab, bc],
        conflicts: [],
      },
    ]);
    m.pairs.push({ a: "c", b: "b", verdict: "different" });
    expect(buildGroups(m, [ab, bc])).toEqual([
      { id: "a", ids: ["a", "b"], clusters: [["a", "b"]], sameRecording: true, matches: [ab], conflicts: [] },
    ]);
  });

  it("keeps both tracks of a 'different' verdict out of one cluster, whatever the input order", () => {
    const m = newManifest([t("a", "T"), t("b", "T"), t("c", "T")]);
    m.pairs.push({ a: "a", b: "b", verdict: "different" });
    const ac = { ...match("a", "c", true), score: 0.97 };
    const cb = { ...match("c", "b", true), score: 0.95 };
    const expected = [
      {
        id: "a",
        ids: ["a", "b", "c"],
        clusters: [["a", "c"], ["b"]],
        sameRecording: true,
        matches: [ac, cb],
        conflicts: [],
      },
    ];
    expect(buildGroups(m, [ac, cb])).toEqual(expected);
    expect(buildGroups(m, [cb, ac])).toEqual(expected);
  });

  it("keeps 'same' verdicts that contradict a 'different' one and lists the conflict", () => {
    const m = newManifest([t("a", "T"), t("b", "T"), t("c", "T")]);
    m.pairs.push(
      { a: "a", b: "c", verdict: "same" },
      { a: "c", b: "b", verdict: "same" },
      { a: "b", b: "a", verdict: "different" },
    );
    expect(buildGroups(m, [])).toEqual([
      {
        id: "a",
        ids: ["a", "b", "c"],
        clusters: [["a", "b", "c"]],
        sameRecording: true,
        matches: [],
        conflicts: [["a", "b"]],
      },
    ]);
  });

  it("treats a cluster with one kept track as resolved", () => {
    const m = newManifest([t("a", "T"), t("b", "T", { excluded: true })]);
    const [group] = buildGroups(m, [match("a", "b", true)]);
    expect(group?.clusters).toEqual([["a", "b"]]);
    expect(group?.sameRecording).toBe(false);
  });

  it("orders the same whatever order the matches arrive in", () => {
    const m = newManifest([t("a", "T"), t("b", "T"), t("c", "U"), t("d", "U"), t("e", "V"), t("f", "V")]);
    const ab = match("a", "b", false);
    const cd = match("c", "d", true);
    const ef = match("e", "f", true);
    const expected = [
      { id: "c", ids: ["c", "d"], clusters: [["c", "d"]], sameRecording: true, matches: [cd], conflicts: [] },
      { id: "e", ids: ["e", "f"], clusters: [["e", "f"]], sameRecording: true, matches: [ef], conflicts: [] },
      {
        id: "a",
        ids: ["a", "b"],
        clusters: [["a"], ["b"]],
        sameRecording: false,
        matches: [ab],
        conflicts: [],
      },
    ];
    expect(buildGroups(m, [ab, cd, ef])).toEqual(expected);
    expect(buildGroups(m, [ef, cd, ab])).toEqual(expected);
  });
});

describe("clusterPartners", () => {
  it("lists the other kept members of the cluster", () => {
    const m = newManifest([t("a", "T"), t("b", "T"), t("c", "T", { excluded: true })]);
    const groups = buildGroups(m, [match("a", "b", true), match("b", "c", true)]);
    expect(clusterPartners(groups, m, "c")).toEqual(["a", "b"]);
    expect(clusterPartners(groups, m, "a")).toEqual(["b"]);
    expect(clusterPartners(groups, m, "z")).toEqual([]);
  });
});

describe("formatGroups", () => {
  it("prints each group's clusters, tracks and pairs", () => {
    const m = newManifest([
      t("a", "Ṭala' al-Badru"),
      t("b", "Ṭala' al-Badru", {
        excluded: true,
        download: { file: "b.opus", durationSec: 301.4, codec: "opus", status: "used" },
      }),
    ]);
    expect(formatGroups(buildGroups(m, [match("a", "b", true, ["name", "audio"])]), m)).toBe(
      [
        "Group a",
        "  cluster 1",
        "    a  300.0 s  mp3 96k  Ṭala' al-Badru - Al-Maqasid",
        "    b  301.4 s  opus  Ṭala' al-Badru - Al-Maqasid  (dropped)",
        "  a ~ b  score 0.97  overlap 0.99  offset 1.250 s  same recording (name, audio)",
        "",
      ].join("\n"),
    );
  });
});

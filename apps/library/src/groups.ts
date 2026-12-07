import type { Match } from "./fingerprint";
import type { Manifest, Track } from "./manifest";

export const pairKey = (a: string, b: string): string => (a < b ? `${a}|${b}` : `${b}|${a}`);

export interface Group {
  /** The smallest member id. */
  id: string;
  ids: string[];
  /** Dropped tracks stay in their cluster, as tag sources. */
  clusters: string[][];
  /** True while some cluster still has more than one kept track. */
  sameRecording: boolean;
  matches: Match[];
  /** "Different" verdicts that "same" verdicts alone put in one cluster. */
  conflicts: [string, string][];
}

class Disjoint {
  private readonly parent = new Map<string, string>();

  find(x: string): string {
    const p = this.parent.get(x);
    if (p === undefined) {
      this.parent.set(x, x);
      return x;
    }
    if (p === x) return x;
    const root = this.find(p);
    this.parent.set(x, root);
    return root;
  }

  union(a: string, b: string): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent.set(ra < rb ? rb : ra, ra < rb ? ra : rb);
  }

  ids(): string[] {
    return [...this.parent.keys()];
  }
}

const compare = (a: string | undefined, b: string | undefined): number =>
  (a ?? "") < (b ?? "") ? -1 : Number((a ?? "") > (b ?? ""));

/**
 * Any candidate match or "same" verdict joins two tracks into a group. Clusters are built greedily: "same"
 * verdicts first, then same-recording hints by descending score, skipping any join that would put the two
 * tracks of a "different" verdict in one cluster.
 */
export function buildGroups(manifest: Manifest, matches: readonly Match[]): Group[] {
  const known = new Set(manifest.tracks.map((t) => t.id));
  const dropped = new Set(manifest.tracks.filter((t) => t.excluded === true).map((t) => t.id));
  const usable = manifest.pairs.filter((p) => known.has(p.a) && known.has(p.b));
  const different = usable.filter((p) => p.verdict === "different");
  const forced = usable
    .filter((p) => p.verdict === "same")
    .toSorted((x, y) => compare(pairKey(x.a, x.b), pairKey(y.a, y.b)));
  const blocked = new Set(different.map((p) => pairKey(p.a, p.b)));
  const live = matches
    .filter((m) => known.has(m.a) && known.has(m.b) && !blocked.has(pairKey(m.a, m.b)))
    .toSorted((x, y) => compare(pairKey(x.a, x.b), pairKey(y.a, y.b)));
  const groups = new Disjoint();
  const clusters = new Disjoint();
  for (const m of live) groups.union(m.a, m.b);
  for (const p of forced) {
    groups.union(p.a, p.b);
    clusters.union(p.a, p.b);
  }
  const conflicts = different
    .filter((p) => clusters.find(p.a) === clusters.find(p.b))
    .map((p): [string, string] => (p.a < p.b ? [p.a, p.b] : [p.b, p.a]))
    .toSorted((x, y) => compare(pairKey(x[0], x[1]), pairKey(y[0], y[1])));
  const hints = live
    .filter((m) => m.same)
    .toSorted((x, y) => y.score - x.score || compare(pairKey(x.a, x.b), pairKey(y.a, y.b)));
  for (const m of hints) {
    const ra = clusters.find(m.a);
    const rb = clusters.find(m.b);
    if (ra === rb) continue;
    const splits = different.some((p) => {
      const rx = clusters.find(p.a);
      const ry = clusters.find(p.b);
      return (rx === ra && ry === rb) || (rx === rb && ry === ra);
    });
    if (!splits) clusters.union(m.a, m.b);
  }
  const members = new Map<string, string[]>();
  for (const id of groups.ids()) {
    const root = groups.find(id);
    members.set(root, [...(members.get(root) ?? []), id]);
  }
  return [...members.values()]
    .map((ids): Group => {
      const sorted = ids.toSorted(compare);
      const byCluster = new Map<string, string[]>();
      for (const id of sorted) {
        const root = clusters.find(id);
        byCluster.set(root, [...(byCluster.get(root) ?? []), id]);
      }
      const clusterList = [...byCluster.values()].toSorted(
        (x, y) => y.length - x.length || compare(x[0], y[0]),
      );
      const inGroup = new Set(sorted);
      return {
        id: sorted[0] ?? "",
        ids: sorted,
        clusters: clusterList,
        sameRecording: clusterList.some((c) => c.filter((id) => !dropped.has(id)).length > 1),
        matches: live.filter((m) => inGroup.has(m.a)),
        conflicts: conflicts.filter(([a]) => inGroup.has(a)),
      };
    })
    .toSorted((x, y) => Number(y.sameRecording) - Number(x.sameRecording) || compare(x.id, y.id));
}

export function clusterPartners(groups: readonly Group[], manifest: Manifest, id: string): string[] {
  const dropped = new Set(manifest.tracks.filter((t) => t.excluded === true).map((t) => t.id));
  const cluster = groups.flatMap((g) => g.clusters).find((c) => c.includes(id)) ?? [];
  return cluster.filter((x) => x !== id && !dropped.has(x));
}

function describeTrack(t: Track): string {
  const used = t.download?.status === "used" ? t.download : undefined;
  const seconds = used?.durationSec ?? t.info.durationSec;
  const codec = used === undefined ? `${t.info.codec} ${Math.round(t.info.bitRate / 1000)}k` : used.codec;
  const title = t.tags.title?.value ?? t.tags.titleArabic?.value ?? t.raw;
  const performer = t.tags.performer === undefined ? "" : ` - ${t.tags.performer.value}`;
  const dropped = t.excluded === true ? "  (dropped)" : "";
  return `${t.id}  ${seconds.toFixed(1)} s  ${codec}  ${title}${performer}${dropped}`;
}

export function formatGroups(groups: readonly Group[], manifest: Manifest): string {
  const byId = new Map(manifest.tracks.map((t) => [t.id, t]));
  const lines: string[] = [];
  for (const group of groups) {
    lines.push(`Group ${group.id}${group.sameRecording ? " (same recording)" : ""}`);
    for (const [c, cluster] of group.clusters.entries()) {
      lines.push(`  cluster ${c + 1}`);
      for (const id of cluster) {
        const track = byId.get(id);
        lines.push(`    ${track === undefined ? id : describeTrack(track)}`);
      }
    }
    for (const [a, b] of group.conflicts)
      lines.push(`  conflict ${a} != ${b}: "same" verdicts contradict a "different" verdict`);
    for (const m of group.matches) {
      const verdict = m.same ? "same recording" : "not matched";
      lines.push(
        `  ${m.a} ~ ${m.b}  score ${m.score.toFixed(2)}  overlap ${m.overlap.toFixed(2)}  offset ${m.offsetSec.toFixed(3)} s  ${verdict} (${m.reasons.join(", ")})`,
      );
    }
  }
  return lines.map((line) => `${line}\n`).join("");
}

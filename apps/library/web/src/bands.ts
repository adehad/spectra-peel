import { PEAK_STRIDE, type BandLevels } from "../../src/peaks";

/** The waveform outline runs from this many dB below full scale at the centre line to 0 dBFS at the edge. */
export const WAVE_RANGE_DB = 48;

/** A band with no typical level, such as treble in a silent file, is weighted as if it sat this low. */
const TYPICAL_FLOOR = 1e-4;

/** A band change smaller than this many dB keeps the band's grey. */
export const CHANGE_DEAD_DB = 0.75;

/** A band change of this many dB or more takes the full red or blue. */
export const CHANGE_FULL_DB = 3;

/** Shades on each side of grey that a band change is rounded to, so a strip draws with few distinct colours. */
export const CHANGE_STEPS = 8;

/** A band peak under this many dBFS on either side is too quiet to compare. */
const COMPARE_FLOOR_DB = -60;

const dbOf = (x: number): number => 20 * Math.log10(x);

/** Height of a full-band peak as a fraction of the half lane, on the `WAVE_RANGE_DB` scale. */
export function outline(peak: number): number {
  if (!(peak > 0)) return 0;
  return Math.min(1, Math.max(0, 1 + dbOf(peak) / WAVE_RANGE_DB));
}

/**
 * For each column of `peaksForRange` output, the distance from the centre line to the outer edge of the bass,
 * mids and treble, as fractions of the half lane. The treble edge is the column's `outline`; each band takes
 * a share of it in proportion to its peak over its typical level, so a quiet band still shows.
 */
export function bandEdges(columns: Float32Array, typical: BandLevels): Float32Array {
  const count = columns.length / PEAK_STRIDE;
  const edges = new Float32Array(count * 3);
  const weights = typical.map((level) => 1 / Math.max(level, TYPICAL_FLOOR));
  for (let c = 0; c < count; c++) {
    const at = c * PEAK_STRIDE;
    const height = outline(columns[at] ?? 0);
    let balanced = 0;
    for (let b = 0; b < 3; b++) balanced += (columns[at + 1 + b] ?? 0) * (weights[b] ?? 0);
    if (!(height > 0 && balanced > 0)) continue;
    let reach = 0;
    for (let b = 0; b < 3; b++) {
      reach += (height * (columns[at + 1 + b] ?? 0) * (weights[b] ?? 0)) / balanced;
      edges[c * 3 + b] = reach;
    }
  }
  return edges;
}

const audible = (peak: number | undefined): peak is number =>
  peak !== undefined && peak > 0 && dbOf(peak) > COMPARE_FLOOR_DB;

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = values.toSorted((a, b) => a - b);
  const half = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? (sorted[half] ?? 0) : ((sorted[half - 1] ?? 0) + (sorted[half] ?? 0)) / 2;
}

/**
 * For each pair of columns, how many dB louder `after` is than `before` in the bass, mids and treble, less the
 * median full-band difference, so a level change across the whole range counts as none. Zero for a band too
 * quiet on either side to compare.
 */
export function bandChanges(after: Float32Array, before: Float32Array): Float32Array {
  const count = Math.min(after.length, before.length) / PEAK_STRIDE;
  const overall: number[] = [];
  for (let c = 0; c < count; c++) {
    const a = after[c * PEAK_STRIDE];
    const b = before[c * PEAK_STRIDE];
    if (audible(a) && audible(b)) overall.push(dbOf(a) - dbOf(b));
  }
  const offset = median(overall);
  const changes = new Float32Array(count * 3);
  for (let c = 0; c < count; c++) {
    for (let band = 0; band < 3; band++) {
      const a = after[c * PEAK_STRIDE + 1 + band];
      const b = before[c * PEAK_STRIDE + 1 + band];
      if (audible(a) && audible(b)) changes[c * 3 + band] = dbOf(a) - dbOf(b) - offset;
    }
  }
  return changes;
}

/**
 * Where a change of `db` falls on a ramp of `2 * CHANGE_STEPS + 1` shades: 0 is the full quieter colour,
 * `CHANGE_STEPS` the grey and `2 * CHANGE_STEPS` the full louder colour.
 */
export function changeShade(db: number): number {
  const amount = Math.min(
    1,
    Math.max(0, (Math.abs(db) - CHANGE_DEAD_DB) / (CHANGE_FULL_DB - CHANGE_DEAD_DB)),
  );
  return CHANGE_STEPS + Math.sign(db) * Math.round(amount * CHANGE_STEPS);
}

const channels = (hex: string): number[] => [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16));

/** `t` of the way from `from` to `to`, both `#rrggbb`. */
export function mixHex(from: string, to: string, t: number): string {
  const a = channels(from);
  const b = channels(to);
  const mixed = a.map((x, i) => Math.round(x + ((b[i] ?? x) - x) * t));
  return `#${mixed.map((x) => x.toString(16).padStart(2, "0")).join("")}`;
}

/** The `changeShade` ramp for one band, from `quieter` through `grey` to `louder`. */
export function changeRamp(quieter: string, grey: string, louder: string): string[] {
  return Array.from({ length: 2 * CHANGE_STEPS + 1 }, (_, k) =>
    k < CHANGE_STEPS
      ? mixHex(grey, quieter, (CHANGE_STEPS - k) / CHANGE_STEPS)
      : mixHex(grey, louder, (k - CHANGE_STEPS) / CHANGE_STEPS),
  );
}

/**
 * Fills each band of `bandEdges` output mirrored about `mid`, one pixel column per column from `x0`, in the
 * colour `colour` gives for that band and column.
 */
export function drawBands(
  ctx: CanvasRenderingContext2D,
  edges: Float32Array,
  x0: number,
  mid: number,
  colour: (band: number, column: number) => string,
): void {
  const columns = edges.length / 3;
  let last = "";
  for (let band = 0; band < 3; band++) {
    for (let c = 0; c < columns; c++) {
      const outer = (edges[c * 3 + band] ?? 0) * mid;
      const inner = band === 0 ? 0 : (edges[c * 3 + band - 1] ?? 0) * mid;
      if (outer <= inner) continue;
      const fill = colour(band, c);
      if (fill !== last) {
        ctx.fillStyle = fill;
        last = fill;
      }
      ctx.fillRect(x0 + c, mid - outer, 1, outer - inner);
      ctx.fillRect(x0 + c, mid + inner, 1, outer - inner);
    }
  }
}

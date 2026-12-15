import { PEAK_STRIDE, type BandLevels } from "../../src/peaks";

/** The waveform outline runs from this many dB below full scale at the centre line to 0 dBFS at the edge. */
export const WAVE_RANGE_DB = 48;

/** A band with no typical level, such as treble in a silent file, is weighted as if it sat this low. */
const TYPICAL_FLOOR = 1e-4;

/** Height of a full-band peak as a fraction of the half lane, on the `WAVE_RANGE_DB` scale. */
export function outline(peak: number): number {
  if (!(peak > 0)) return 0;
  return Math.min(1, Math.max(0, 1 + (20 * Math.log10(peak)) / WAVE_RANGE_DB));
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

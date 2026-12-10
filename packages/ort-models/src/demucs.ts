import { DEMUCS, type SeparationModel } from "@spectra-peel/engine";
import type { InferenceSession } from "onnxruntime-common";
import type { OrtRuntime } from "./runtime";

const ALL_SOURCES: readonly number[] = DEMUCS.sources.map((_, i) => i);

/** Runs an HT-Demucs graph and keeps the `keep` sources of its four, in that order. */
export class OrtDemucs implements SeparationModel {
  private readonly rt: OrtRuntime;
  private readonly session: InferenceSession;
  private readonly keep: readonly number[];

  constructor(rt: OrtRuntime, session: InferenceSession, keep: readonly number[] = ALL_SOURCES) {
    this.rt = rt;
    this.session = session;
    this.keep = keep;
  }

  async run(mix: Float32Array): Promise<Float32Array> {
    const out = await this.session.run({ mix: new this.rt.Tensor("float32", mix, [1, 2, DEMUCS.segment]) });
    const stems = out["stems"];
    const data = await stems?.getData();
    stems?.dispose();
    if (!(data instanceof Float32Array)) throw new Error("model has no float32 'stems' output");
    if (this.keep.length === DEMUCS.sources.length) return data;
    const n = 2 * DEMUCS.segment;
    const picked = new Float32Array(this.keep.length * n);
    for (const [j, s] of this.keep.entries()) picked.set(data.subarray(s * n, (s + 1) * n), j * n);
    return picked;
  }
}

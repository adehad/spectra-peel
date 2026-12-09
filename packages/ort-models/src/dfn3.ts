import { DFN3, type Dfn3Model } from "@spectra-peel/engine";
import type { InferenceSession, Tensor } from "onnxruntime-common";
import { float32, type OrtRuntime } from "./runtime";

// Names reference/stream_dfn3.py exposes, in its GRUS and PADS order.
const GRU_OUTPUTS: Record<string, string> = {
  enc: "/enc/emb_gru/gru/GRU_output_0",
  erb0: "/erb_dec/emb_gru/gru/GRU_output_0",
  erb1: "/erb_dec/emb_gru/gru/GRU_1_output_0",
  df0: "/df_dec/df_gru/gru/GRU_output_0",
  df1: "/df_dec/df_gru/gru/GRU_1_output_0",
};
const PAD_INPUTS: Record<string, { tensor: string; frames: number; channels: number; width: number }> = {
  erb: { tensor: "/Pad_output_0", frames: 2, channels: 1, width: 32 },
  df: { tensor: "/Pad_1_output_0", frames: 2, channels: 2, width: 96 },
  dfp: { tensor: "/enc/df_conv0/df_conv0.4/Relu_output_0", frames: 4, channels: 64, width: 96 },
};
const HIDDEN = 256;

/** Carries the resumable graph's GRU and convolution state between chunks. */
export class OrtDfn3 implements Dfn3Model {
  private readonly rt: OrtRuntime;
  private readonly session: InferenceSession;
  private state = new Map<string, Tensor>();

  constructor(rt: OrtRuntime, session: InferenceSession) {
    this.rt = rt;
    this.session = session;
    for (const name of Object.keys(GRU_OUTPUTS)) {
      this.state.set(`h_${name}`, new rt.Tensor("float32", new Float32Array(HIDDEN), [1, 1, HIDDEN]));
    }
    for (const [name, p] of Object.entries(PAD_INPUTS)) {
      const shape = [1, p.channels, p.frames, p.width];
      this.state.set(
        `hist_${name}`,
        new rt.Tensor("float32", new Float32Array(p.channels * p.frames * p.width), shape),
      );
    }
  }

  async run(featErb: Float32Array, featSpec: Float32Array, frames: number, keep: number) {
    const { Tensor } = this.rt;
    const feeds: Record<string, Tensor> = {
      feat_erb: new Tensor("float32", featErb, [1, 1, frames, DFN3.erbBands]),
      feat_spec: new Tensor("float32", featSpec, [1, 2, frames, DFN3.dfBins]),
      ...Object.fromEntries(this.state),
    };
    const fetches = [
      "erb_mask",
      "df_coefs",
      ...Object.values(GRU_OUTPUTS),
      ...Object.values(PAD_INPUTS).map((p) => p.tensor),
    ];
    const out = await this.session.run(feeds, fetches);
    const erbMask = await float32(out["erb_mask"], "erb_mask");
    const dfCoefs = await float32(out["df_coefs"], "df_coefs");

    const next = new Map<string, Tensor>();
    for (const [name, tensor] of Object.entries(GRU_OUTPUTS)) {
      const y = await float32(out[tensor], tensor);
      next.set(
        `h_${name}`,
        new Tensor("float32", y.slice((keep - 1) * HIDDEN, keep * HIDDEN), [1, 1, HIDDEN]),
      );
    }
    for (const [name, p] of Object.entries(PAD_INPUTS)) {
      const pre = await float32(out[p.tensor], p.tensor);
      const hist = new Float32Array(p.channels * p.frames * p.width);
      for (let c = 0; c < p.channels; c++) {
        const from = (c * frames + keep - p.frames) * p.width;
        hist.set(pre.subarray(from, from + p.frames * p.width), c * p.frames * p.width);
      }
      next.set(`hist_${name}`, new Tensor("float32", hist, [1, p.channels, p.frames, p.width]));
    }
    for (const t of Object.values(out)) t.dispose();
    this.state = next;
    return { erbMask, dfCoefs };
  }
}

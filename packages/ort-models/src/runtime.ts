import type { Tensor } from "onnxruntime-common";

/** The runtime's Tensor constructor: onnxruntime-web in the workers, onnxruntime-node in the CLI. */
export interface OrtRuntime {
  Tensor: typeof Tensor;
}

export async function float32(t: Tensor | undefined, name: string): Promise<Float32Array> {
  const data = await t?.getData();
  if (!(data instanceof Float32Array)) throw new Error(`model output ${name} missing or not float32`);
  return data;
}

export function concatFloat32(parts: readonly Float32Array[]): Float32Array {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** First-in first-out sample queue for one channel. */
export class SampleQueue {
  private parts: Float32Array[] = [];
  private head = 0;
  length = 0;

  push(x: Float32Array): void {
    if (x.length === 0) return;
    this.parts.push(x);
    this.length += x.length;
  }

  /** Zero-filled past what the queue holds. */
  take(n: number): Float32Array {
    const out = new Float32Array(n);
    let at = 0;
    while (at < n) {
      const part = this.parts[0];
      if (!part) break;
      const k = Math.min(n - at, part.length - this.head);
      out.set(part.subarray(this.head, this.head + k), at);
      at += k;
      this.head += k;
      if (this.head === part.length) {
        this.parts.shift();
        this.head = 0;
      }
    }
    this.length -= at;
    return out;
  }
}

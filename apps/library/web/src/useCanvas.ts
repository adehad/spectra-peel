import { useEffect, useLayoutEffect, useRef, useState } from "react";

export interface CanvasSize {
  width: number;
  height: number;
  dpr: number;
}

/**
 * Keeps a canvas's backing store at its CSS size times devicePixelRatio, including when the ratio changes
 * (browser zoom, or a move to another screen), which resizes nothing.
 */
export function useCanvas() {
  const ref = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState<CanvasSize>({ width: 0, height: 0, dpr: 1 });
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return undefined;
    let box = { width: 0, height: 0 };
    let query: MediaQueryList | null = null;
    const apply = (): void => {
      const dpr = globalThis.devicePixelRatio || 1;
      const width = Math.round(box.width * dpr);
      const height = Math.round(box.height * dpr);
      canvas.width = width;
      canvas.height = height;
      setSize({ width, height, dpr });
    };
    // A resolution query matches one ratio only, so it is armed again for the new ratio after each change.
    const arm = (): void => {
      query?.removeEventListener("change", onRatio);
      query = matchMedia(`(resolution: ${globalThis.devicePixelRatio || 1}dppx)`);
      query.addEventListener("change", onRatio);
    };
    function onRatio(): void {
      arm();
      apply();
    }
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      box = entry.contentRect;
      apply();
    });
    observer.observe(canvas);
    arm();
    return () => {
      observer.disconnect();
      query?.removeEventListener("change", onRatio);
    };
  }, []);
  return [ref, size] as const;
}

/** Calls `draw` every animation frame while mounted. */
export function useFrame(draw: () => void) {
  const latest = useRef(draw);
  useLayoutEffect(() => {
    latest.current = draw;
  });
  useEffect(() => {
    let id = 0;
    const loop = () => {
      latest.current();
      id = requestAnimationFrame(loop);
    };
    id = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(id);
  }, []);
}

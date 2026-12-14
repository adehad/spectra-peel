import type { ComponentType } from "react";
import type { Stages, Track } from "../../src/manifest";
import { cleanupFindings } from "../../src/stage-view";
import { LevellerOverlay } from "./stages/LevellerCurve";
import { CleanupPanel, DenoisePanel, LevellerPanel } from "./stages/StageParamsPanel";

export interface TrackPanelProps {
  trackId: string;
}

/** Drawn under a stage's toggle while the stage is on, for its parameters, state and run time. */
export const STAGE_PANELS: Partial<Record<keyof Stages, ComponentType<TrackPanelProps>>> = {
  leveller: LevellerPanel,
  cleanup: CleanupPanel,
  denoise: DenoisePanel,
};

/** Why the analysis suggests turning a stage on, shown beside its toggle while it is off. */
export const STAGE_SUGGESTIONS: Partial<Record<keyof Stages, (track: Track) => string | undefined>> = {
  cleanup: (track) => {
    const findings = cleanupFindings(track);
    return findings.length === 0 ? undefined : `suggested: ${findings.join(", ")}`;
  },
};

/** Where the built output sits on `BuildStrip`, in CSS pixels. Output time `t` is at `x0 + t * pxPerSec`. */
export interface OutputGeometry {
  width: number;
  height: number;
  /** Output time 0, which is the trim start on the input timeline. */
  x0: number;
  pxPerSec: number;
  /** The output's length in seconds. */
  outSec: number;
}

export interface BuildOverlayProps extends TrackPanelProps {
  geometry: OutputGeometry;
}

/**
 * Layers drawn over `BuildStrip` while their stage is on, each an absolutely positioned element of
 * `geometry.width` by `geometry.height` with the class `build-overlay`: a `<figure>` when it carries a name.
 */
export const BUILD_OVERLAYS: Partial<Record<keyof Stages, ComponentType<BuildOverlayProps>>> = {
  leveller: LevellerOverlay,
};

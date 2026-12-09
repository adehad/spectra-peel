import type { ComponentType } from "react";
import type { Stages } from "../../src/manifest";

export interface TrackPanelProps {
  trackId: string;
}

/** Drawn under a stage's toggle while the stage is on, for its parameters, state and run time. */
export const STAGE_PANELS: Partial<Record<keyof Stages, ComponentType<TrackPanelProps>>> = {};

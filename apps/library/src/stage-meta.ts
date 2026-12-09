import { LEVELLER_DEFAULTS } from "./manifest";
import type { StatusCheck } from "./server/stage-status";
import type { StageOptions } from "./stage-view";

export const LEVELLER_OPTIONS: StageOptions = {
  params: [
    {
      key: "rangeDb",
      label: "Range",
      choices: [
        { value: 4, label: "±4 dB" },
        { value: 6, label: "±6 dB" },
        { value: 9, label: "±9 dB" },
        { value: 12, label: "±12 dB" },
      ],
    },
    {
      key: "speed",
      label: "Speed",
      choices: [
        { value: "slow", label: "Slow" },
        { value: "medium", label: "Medium" },
        { value: "fast", label: "Fast" },
      ],
    },
  ],
  defaults: { rangeDb: LEVELLER_DEFAULTS.rangeDb, speed: LEVELLER_DEFAULTS.speed },
};

/** The leveller is plain DSP, so it runs wherever the server does. */
export const levellerCheck: StatusCheck = () => Promise.resolve({ live: true, options: LEVELLER_OPTIONS });

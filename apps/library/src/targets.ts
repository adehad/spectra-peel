/** The integrated loudness a build brings each track to, in LUFS. */
export const LOUDNESS_TARGET = -16;
export const TRUE_PEAK_CEILING = -1;
/** Opus decoding overshoots true peak by up to ~1 dB. */
export const ENCODE_HEADROOM_DB = 1;

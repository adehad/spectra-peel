import { DRAFT_TEMPLATES } from "../maqam";
import type { MaqamFamily } from "../manifest";
import { PITCH_RATE } from "../pitch";

const NOTES = 60;
const NOTE_SEC = 0.3;
const FINAL_SEC = 1.5;

function harmonic(phase: number): number {
  let x = 0;
  for (let h = 1; h <= 5; h++) x += Math.sin(h * phase) / h;
  return x;
}

/**
 * 60 notes on the family's degrees, drawn by template weight, then 1.5 s on the tonic. Three voices
 * detuned by -8, 0 and +8 cents, 5.5 Hz vibrato of ±20 cents, and optionally a drone an octave under.
 */
export function chant(
  family: MaqamFamily,
  tonicHz: number,
  rand: () => number,
  drone: boolean,
): Float32Array {
  const degrees = DRAFT_TEMPLATES[family];
  const total = degrees.reduce((s, d) => s + d.weight, 0);
  const pick = (): number => {
    let r = (rand() + 0.5) * total;
    for (const d of degrees) {
      r -= d.weight;
      if (r <= 0) return d.cents;
    }
    return 0;
  };
  const notes = [...Array.from({ length: NOTES }, pick), 0];
  const n = Math.round((NOTES * NOTE_SEC + FINAL_SEC) * PITCH_RATE);
  const out = new Float32Array(n);
  for (const detune of [-8, 0, 8]) {
    let phase = 0;
    for (let i = 0; i < n; i++) {
      const t = i / PITCH_RATE;
      const note = notes[Math.min(Math.floor(t / NOTE_SEC), NOTES)] ?? 0;
      const cents = note + detune + 20 * Math.sin(2 * Math.PI * 5.5 * t);
      phase += (2 * Math.PI * tonicHz * 2 ** (cents / 1200)) / PITCH_RATE;
      out[i] = (out[i] ?? 0) + 0.03 * harmonic(phase);
    }
  }
  if (drone) {
    let phase = 0;
    for (let i = 0; i < n; i++) {
      phase += (2 * Math.PI * (tonicHz / 2)) / PITCH_RATE;
      out[i] = (out[i] ?? 0) + 0.02 * harmonic(phase);
    }
  }
  return out;
}

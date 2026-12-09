export interface PlayerControls {
  toggle: () => void;
  switchSide: () => void;
}

let current: PlayerControls | null = null;

/** The open editor's player, so the global Space and B keys reach it. */
export function registerPlayer(controls: PlayerControls): () => void {
  current = controls;
  return () => {
    if (current === controls) current = null;
  };
}

export const currentPlayer = (): PlayerControls | null => current;

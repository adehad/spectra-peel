import { rename } from "node:fs/promises";

const TRANSIENT = new Set(["EPERM", "EBUSY", "EACCES"]);
const ATTEMPTS = 10;
const STEP_MS = 20;

const transient = (error: unknown): boolean =>
  error instanceof Error && "code" in error && typeof error.code === "string" && TRANSIENT.has(error.code);

/**
 * Renames `from` over `to`. On Windows that fails for a moment with EPERM, EBUSY or EACCES while another
 * process (an antivirus scan, the search indexer) has `to` open, so those are retried for about a second.
 */
export async function renameReplacing(
  from: string,
  to: string,
  move: (from: string, to: string) => Promise<void> = rename,
  windows = process.platform === "win32",
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await move(from, to);
      return;
    } catch (error) {
      if (!windows || attempt >= ATTEMPTS || !transient(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, STEP_MS * attempt));
    }
  }
}

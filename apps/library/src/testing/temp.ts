import { rm } from "node:fs/promises";

/**
 * Removes a temporary folder and everything in it. On Windows an antivirus scan, the search indexer or a
 * process that is still exiting can hold a file for a moment; only the promise form of `rm` honours
 * `maxRetries` there, so this waits that out instead of failing with EPERM or EBUSY.
 */
export function removeTemp(path: string): Promise<void> {
  return rm(path, { recursive: true, force: true, maxRetries: 10 });
}

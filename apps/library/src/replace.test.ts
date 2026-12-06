import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renameReplacing } from "./replace";

const failure = (code: string): Error => Object.assign(new Error(code), { code });

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("renameReplacing", () => {
  it("retries a rename that Windows refuses for a moment", async () => {
    const move = vi
      .fn<(from: string, to: string) => Promise<void>>()
      .mockRejectedValueOnce(failure("EPERM"))
      .mockRejectedValueOnce(failure("EBUSY"))
      .mockResolvedValueOnce(undefined);
    const done = renameReplacing("a.part", "a", move, true);
    await vi.runAllTimersAsync();
    await done;
    expect(move).toHaveBeenCalledTimes(3);
  });

  it("gives up after ten tries, and at once on any other error or platform", async () => {
    const busy = vi.fn<(from: string, to: string) => Promise<void>>().mockRejectedValue(failure("EACCES"));
    const settled = renameReplacing("a.part", "a", busy, true).catch((error: unknown) => error);
    await vi.runAllTimersAsync();
    expect(await settled).toMatchObject({ code: "EACCES" });
    expect(busy).toHaveBeenCalledTimes(10);

    const missing = vi.fn<(from: string, to: string) => Promise<void>>().mockRejectedValue(failure("ENOENT"));
    await expect(renameReplacing("a.part", "a", missing, true)).rejects.toMatchObject({ code: "ENOENT" });
    expect(missing).toHaveBeenCalledTimes(1);

    const posix = vi.fn<(from: string, to: string) => Promise<void>>().mockRejectedValue(failure("EPERM"));
    await expect(renameReplacing("a.part", "a", posix, false)).rejects.toMatchObject({ code: "EPERM" });
    expect(posix).toHaveBeenCalledTimes(1);
  });
});

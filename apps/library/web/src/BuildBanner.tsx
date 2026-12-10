import { useMemo } from "react";
import type { JobKind } from "../../src/server/wire";
import { errorText, notify, startBuild } from "./actions";
import { useLibrary } from "./store";

const JOB_LABELS: Readonly<Record<JobKind, string>> = {
  build: "Building",
  download: "Downloading",
  stages: "Running stages",
};

/** The running job's progress, or else what a rebuild would do and the button that starts it. */
export function BuildBanner() {
  const rows = useLibrary((s) => s.rows);
  const job = useLibrary((s) => s.job);
  const removals = useLibrary((s) => s.summary.pendingRemovals);
  const stale = useMemo(
    () => [...rows.values()].filter((r) => !r.excluded && r.state !== "built").map((r) => r.id),
    [rows],
  );
  if (job !== null) {
    const label = JOB_LABELS[job.kind];
    return (
      <div className="banner">
        <output>
          {label} {job.done} of {job.total}
          {job.failures > 0 ? `, ${job.failures} failed` : ""}
        </output>
        <progress max={Math.max(1, job.total)} value={job.done} aria-label={`${label} progress`} />
      </div>
    );
  }
  if (stale.length === 0 && removals === 0) return null;
  return (
    <div className="banner">
      <output>
        <span className="est" aria-hidden="true" /> {stale.length} edited, not built
      </output>
      {removals > 0 && (
        <span>
          {removals} pending removal{removals === 1 ? "" : "s"}
        </span>
      )}
      <button
        type="button"
        className="primary"
        onClick={() => void startBuild(stale).catch((e: unknown) => notify(errorText(e)))}
      >
        Rebuild changed ({stale.length})
      </button>
    </div>
  );
}

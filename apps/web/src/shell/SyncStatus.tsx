import type { LiveSyncStatus } from "../lib/useLiveSync.ts";

const PROBLEMS: Record<Exclude<LiveSyncStatus, "connected">, { label: string; title: string }> = {
  connecting: {
    label: "Connecting…",
    title: "Changes from elsewhere show up once this is over",
  },
  reconnecting: {
    label: "Reconnecting…",
    title: "Changes from elsewhere show up once this is over",
  },
  offline: {
    label: "B4Work isn't running",
    title: "Nothing is saved until B4Work is running again",
  },
};

/** Says when changes from agents and other windows can't show up. Usually there is nothing to say. */
export function SyncStatus({ status }: { status: LiveSyncStatus }) {
  if (status === "connected") return null;
  const problem = PROBLEMS[status];
  return (
    <span
      title={problem.title}
      className="b4-appear-late flex items-center gap-1.5 text-xs text-ink-secondary"
    >
      <span
        className={`h-1.5 w-1.5 shrink-0 rounded-full ${status === "offline" ? "bg-danger" : "bg-warning"}`}
      />
      {problem.label}
    </span>
  );
}

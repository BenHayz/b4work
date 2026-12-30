import type { ProjectStatus } from "@b4work/contracts";
import { PROJECT_STATUS_LABELS } from "@b4work/contracts/projects";

const STATUS_BADGE_CLASS: Record<ProjectStatus, string> = {
  planned: "border-border-strong bg-surface-card text-ink-secondary",
  active: "border-accent/40 bg-accent/15 text-ink-primary",
  paused: "border-warning/40 bg-warning/10 text-warning",
  done: "border-emerald-500/40 bg-emerald-500/10 text-emerald-400",
  canceled: "border-border-subtle bg-surface-card text-ink-muted",
};

export function ProjectStatusBadge(props: { status: ProjectStatus }) {
  return (
    <span
      className={`inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-2xs font-medium ${STATUS_BADGE_CLASS[props.status]}`}
    >
      {PROJECT_STATUS_LABELS[props.status]}
    </span>
  );
}

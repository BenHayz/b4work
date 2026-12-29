import type { UpcomingProjectTarget } from "@b4work/contracts";
import {
  describeItemsDueAfterTarget,
  describeProjectProgress,
  describeTargetDate,
} from "@b4work/contracts/projects";
import { Link } from "@tanstack/react-router";
import { Flag } from "lucide-react";
import { Bidi } from "../../ui/BidiText.tsx";
import { LIST_CARD } from "../../ui/listStyles.ts";
import { Section } from "../../ui/Section.tsx";

/** Projects whose target day is in the next week (or passed while items remain open). */
export function ProjectsComingUp(props: {
  projects: readonly UpcomingProjectTarget[];
  dateKey: string;
  isToday: boolean;
}) {
  const { projects, dateKey, isToday } = props;
  const visible = isToday ? projects : projects.filter((project) => project.targetDate === dateKey);
  if (visible.length === 0) return null;

  return (
    <Section title="Projects">
      <div className={LIST_CARD}>
        {visible.map((project) => {
          const target = describeTargetDate(project.targetDate, dateKey);
          const progress = describeProjectProgress(project.doneItems, project.totalItems);
          const key = project.projectId
            ? `project:${project.projectId}`
            : `space:${project.spaceId}`;
          const color = project.projectColor ?? project.spaceColor;
          const title = project.projectName ?? project.spaceName;
          const content = (
            <>
              <span className="flex min-w-0 items-center gap-2 font-medium text-ink-primary">
                <Flag aria-hidden="true" className="h-3.5 w-3.5 shrink-0" style={{ color }} />
                <Bidi className="b4-bidi truncate">{title}</Bidi>
                {project.projectName && (
                  <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border-subtle bg-surface-card px-1.5 py-0.5 text-2xs font-normal text-ink-secondary">
                    <span
                      className="h-1.5 w-1.5 shrink-0 rounded-full"
                      style={{ backgroundColor: project.spaceColor }}
                    />
                    <Bidi className="b4-bidi truncate">{project.spaceName}</Bidi>
                  </span>
                )}
              </span>
              <span className="flex flex-wrap items-center gap-x-2 text-xs text-ink-secondary">
                <span>{target.label}</span>
                {progress && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="tabular-nums">{progress}</span>
                  </>
                )}
                {project.dueAfterTargetCount > 0 && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>{describeItemsDueAfterTarget(project.dueAfterTargetCount)}</span>
                  </>
                )}
              </span>
            </>
          );
          const rowClass =
            "flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-2.5 text-sm transition-colors focus-visible:outline-hidden hover:bg-surface-hover/50 focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset";
          if (project.projectSlug) {
            return (
              <Link
                key={key}
                to="/s/$slug/p/$projectSlug"
                params={{ slug: project.spaceSlug, projectSlug: project.projectSlug }}
                className={rowClass}
              >
                {content}
              </Link>
            );
          }
          return (
            <Link
              key={key}
              to="/s/$slug"
              params={{ slug: project.spaceSlug }}
              search={{ view: "overview" }}
              className={rowClass}
            >
              {content}
            </Link>
          );
        })}
      </div>
    </Section>
  );
}

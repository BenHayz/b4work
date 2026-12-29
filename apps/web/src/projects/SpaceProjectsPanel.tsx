import type { Project, ProjectStatus, ProjectWithProgress, SpaceWithMeta } from "@b4work/contracts";
import {
  describeItemsDueAfterTarget,
  describeProjectProgress,
  describeTargetDate,
  isOpenProjectStatus,
  PROJECT_STATUS_LABELS,
} from "@b4work/contracts/projects";
import { countOf } from "@b4work/contracts/words";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Archive, ArchiveRestore, Flag, FolderKanban, Pencil, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { api } from "../lib/api.ts";
import { useTodayDateKey } from "../lib/date.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { useUndoableChange } from "../lib/useUndoableChange.ts";
import { Bidi } from "../ui/BidiText.tsx";
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { Dialog } from "../ui/Dialog.tsx";
import { LoadError } from "../ui/LoadError.tsx";
import { Menu } from "../ui/Menu.tsx";
import { SpaceProjectDialog } from "./SpaceProjectDialog.tsx";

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

/** Projects tab inside a Space: lists all projects with progress, status, target dates, and CRUD. */
export default function SpaceProjectsPanel(props: { entry: SpaceWithMeta }) {
  const { space } = props.entry;
  const todayKey = useTodayDateKey();
  const queryClient = useQueryClient();
  const change = useUndoableChange();

  const [showArchived, setShowArchived] = useState(false);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<Project | null>(null);
  const [deleting, setDeleting] = useState<ProjectWithProgress | null>(null);

  const projectsQuery = useQuery({
    queryKey: [...queryKeys.spaceProjects(space.id), showArchived ? "with-archived" : "live"],
    queryFn: () =>
      api.listSpaceProjects(space.id, { includeArchived: showArchived, includeClosed: true }),
  });

  const projects = projectsQuery.data?.projects ?? [];
  const hasArchivedInBootstrap = (props.entry.projects ?? []).some((p) => p.archivedAt !== null);

  function invalidateProjectCaches(): void {
    void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.spaceProjectsPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.spaceOverviewPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.projectsPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.todayPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.itemsPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.trashPrefix });
  }

  function toggleArchive(project: Project): void {
    const nextArchivedAt = project.archivedAt ? null : new Date().toISOString();
    change.mutate({
      topic: `project:${project.id}:archivedAt`,
      run: async (options) => {
        await api.updateProject(project.id, { archivedAt: nextArchivedAt }, options);
        invalidateProjectCaches();
        return nextArchivedAt
          ? `Archived project “${project.name}”`
          : `Unarchived project “${project.name}”`;
      },
    });
  }

  function confirmDelete(entry: ProjectWithProgress): void {
    const { project } = entry;
    setDeleting(null);
    change.mutate({
      topic: `project:${project.id}:delete`,
      run: async (options) => {
        await api.deleteProject(project.id, options);
        invalidateProjectCaches();
        return `Deleted project “${project.name}”`;
      },
    });
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-ink-primary">Projects</h2>
          <p className="text-xs text-ink-secondary">
            Track focused initiatives inside {space.name}, each with its own status, target date,
            and progress.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {(hasArchivedInBootstrap || showArchived) && (
            <label className="inline-flex items-center gap-1.5 text-xs text-ink-secondary">
              <input
                type="checkbox"
                checked={showArchived}
                onChange={(e) => setShowArchived(e.target.checked)}
                className="rounded border-border-subtle accent-accent"
              />
              Show archived
            </label>
          )}
          <button type="button" onClick={() => setCreating(true)} className={PRIMARY_BUTTON}>
            <Plus className="h-3.5 w-3.5" />
            New project
          </button>
        </div>
      </div>

      {projectsQuery.isError ? (
        <LoadError
          message="Could not load projects for this Space."
          onRetry={() => void projectsQuery.refetch()}
        />
      ) : projectsQuery.isPending ? (
        <p className="rounded-lg border border-border-subtle bg-surface-elevated p-6 text-sm text-ink-secondary">
          Loading projects...
        </p>
      ) : projects.length === 0 ? (
        <div className="flex flex-col items-start gap-3 rounded-lg border border-border-subtle bg-surface-elevated p-6">
          <div className="flex items-center gap-2 text-sm font-medium text-ink-primary">
            <FolderKanban className="h-4 w-4 text-ink-muted" />
            No projects in {space.name} yet
          </div>
          <p className="max-w-lg text-xs text-ink-secondary">
            Group related items inside {space.name} into a project when they share a finish line or
            goal.
          </p>
          <button type="button" onClick={() => setCreating(true)} className={SECONDARY_BUTTON}>
            <Plus className="h-3.5 w-3.5" />
            New project
          </button>
        </div>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {projects.map((entry) => {
            const { project } = entry;
            const progressText = describeProjectProgress(entry.doneItems, entry.totalItems);
            const pct =
              entry.totalItems > 0 ? Math.round((entry.doneItems / entry.totalItems) * 100) : 0;
            const target = project.targetDate
              ? describeTargetDate(project.targetDate, todayKey, { style: "short" })
              : null;
            const isDimmed = project.archivedAt !== null || !isOpenProjectStatus(project.status);

            return (
              <article
                key={project.id}
                className={`flex flex-col justify-between gap-3 rounded-lg border border-border-subtle bg-surface-elevated p-4 transition-colors hover:border-border-strong ${
                  isDimmed ? "opacity-80" : ""
                }`}
              >
                <div className="space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <Link
                      to="/s/$slug/p/$projectSlug"
                      params={{ slug: space.slug, projectSlug: project.slug }}
                      className="flex min-w-0 flex-1 items-center gap-2 text-sm font-semibold text-ink-primary focus-visible:outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-accent"
                    >
                      <span
                        className="h-2.5 w-2.5 shrink-0 rounded-full"
                        style={{ backgroundColor: project.color }}
                      />
                      <Bidi className="b4-bidi truncate">{project.name}</Bidi>
                    </Link>
                    <div className="flex shrink-0 items-center gap-1">
                      <ProjectStatusBadge status={project.status} />
                      <Menu
                        label={`Options for project "${project.name}"`}
                        groups={[
                          {
                            entries: [
                              {
                                label: "Edit project",
                                icon: Pencil,
                                onSelect: () => setEditing(project),
                              },
                              {
                                label: project.archivedAt ? "Unarchive" : "Archive",
                                icon: project.archivedAt ? ArchiveRestore : Archive,
                                onSelect: () => toggleArchive(project),
                              },
                            ],
                          },
                          {
                            entries: [
                              {
                                label: "Delete project",
                                icon: Trash2,
                                danger: true,
                                onSelect: () => setDeleting(entry),
                              },
                            ],
                          },
                        ]}
                      />
                    </div>
                  </div>

                  {project.description && (
                    <p className="b4-bidi line-clamp-2 text-xs text-ink-secondary">
                      {project.description}
                    </p>
                  )}
                </div>

                <div className="space-y-2">
                  <div className="space-y-1">
                    <div className="flex items-center justify-between gap-2 text-2xs text-ink-secondary tabular-nums">
                      <span>{progressText ?? "No items yet"}</span>
                      <span>
                        {entry.openItems > 0
                          ? countOf(entry.openItems, "open")
                          : entry.totalItems > 0
                            ? "All done"
                            : ""}
                      </span>
                    </div>
                    <div
                      aria-hidden="true"
                      className="h-1.5 w-full overflow-hidden rounded-full bg-surface-card"
                    >
                      <div
                        className="h-full rounded-full transition-[width]"
                        style={{ width: `${pct}%`, backgroundColor: project.color }}
                      />
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-2xs text-ink-muted">
                    {target ? (
                      <span className="inline-flex items-center gap-1 text-ink-secondary">
                        <Flag
                          aria-hidden="true"
                          className="h-3 w-3 shrink-0"
                          style={{ color: project.color }}
                        />
                        {target.label}
                      </span>
                    ) : (
                      <span>No target date</span>
                    )}
                    {project.archivedAt && (
                      <span className="rounded bg-surface-card px-1.5 py-0.5 text-ink-muted">
                        Archived
                      </span>
                    )}
                    {(entry.dueAfterTargetCount ?? 0) > 0 && (
                      <span className="text-warning">
                        {describeItemsDueAfterTarget(entry.dueAfterTargetCount ?? 0)}
                      </span>
                    )}
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {creating && (
        <SpaceProjectDialog
          spaceId={space.id}
          spaceName={space.name}
          defaultColor={space.color}
          onClose={() => setCreating(false)}
        />
      )}

      {editing && (
        <SpaceProjectDialog
          spaceId={space.id}
          spaceName={space.name}
          project={editing}
          onClose={() => setEditing(null)}
        />
      )}

      {deleting && (
        <Dialog
          title={`Delete project “${deleting.project.name}”?`}
          onClose={() => setDeleting(null)}
          actions={
            <button
              type="button"
              onClick={() => confirmDelete(deleting)}
              className={`${SECONDARY_BUTTON} text-danger`}
            >
              Delete project
            </button>
          }
        >
          <p>
            Moves “<Bidi>{deleting.project.name}</Bidi>” to the trash.{" "}
            {deleting.totalItems > 0
              ? `Its ${countOf(deleting.totalItems, "item")} will stay in ${space.name} without a project (and will reconnect if you undo or restore).`
              : "You can undo or restore it from the trash later."}
          </p>
        </Dialog>
      )}
    </div>
  );
}

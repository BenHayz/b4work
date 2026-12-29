import type { BootstrapPayload, QuietProject } from "@b4work/contracts";
import {
  describeProjectProgress,
  describeQuietProject,
  formatTargetDateLabel,
} from "@b4work/contracts/projects";
import { countOf } from "@b4work/contracts/words";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Archive, CalendarCheck, Compass, Pause, Trash2 } from "lucide-react";
import { useState } from "react";
import { api } from "../../lib/api.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { useItemActions } from "../../lib/useItemActions.ts";
import { useUndoableChange } from "../../lib/useUndoableChange.ts";
import { useWorkspaceIndex } from "../../lib/useWorkspaceIndex.ts";
import { DeleteSpaceDialog } from "../../space-settings/DeleteSpaceDialog.tsx";
import { Bidi } from "../../ui/BidiText.tsx";
import { QUIET_BUTTON, SECONDARY_BUTTON } from "../../ui/buttonStyles.ts";
import { Dialog } from "../../ui/Dialog.tsx";
import { ItemPicker } from "../../ui/ItemPicker.tsx";
import { LIST_CARD } from "../../ui/listStyles.ts";
import { Section } from "../../ui/Section.tsx";
import { SnoozePopover } from "../../ui/SnoozePopover.tsx";

function quietKey(project: QuietProject): string {
  return project.projectId ? `project:${project.projectId}` : `space:${project.spaceId}`;
}

function quietLabel(project: QuietProject): string {
  return project.projectName ?? project.spaceName;
}

/** Projects with open work that have had no activity, progress, or planned items for a week. */
export function QuietProjects(props: {
  quietProjects: readonly QuietProject[];
  bootstrap: BootstrapPayload;
  todayKey: string;
  onOpenItem: (itemId: string) => void;
}) {
  const { quietProjects, bootstrap, todayKey, onOpenItem } = props;
  const queryClient = useQueryClient();
  const actions = useItemActions();
  const leaveChange = useUndoableChange();
  const { labelById } = useWorkspaceIndex(bootstrap);
  const [pickingKey, setPickingKey] = useState<string | null>(null);
  const [puttingAway, setPuttingAway] = useState<QuietProject | null>(null);

  if (quietProjects.length === 0) return null;

  function invalidateAll() {
    void queryClient.invalidateQueries({ queryKey: queryKeys.weeklyReviewPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.projectsPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.spaceProjectsPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.spacesPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.itemsPrefix });
  }

  function leaveAsIs(project: QuietProject) {
    const label = quietLabel(project);
    if (project.projectId) {
      const projectId = project.projectId;
      leaveChange.mutate({
        topic: `project:${projectId}:leftAsItIsOn`,
        run: async (batch) => {
          await api.updateProject(projectId, { settings: { leftAsItIsOn: todayKey } }, batch);
          invalidateAll();
          return `Left “${label}” as it is`;
        },
      });
      return;
    }
    leaveChange.mutate({
      topic: `space:${project.spaceId}:leftAsItIsOn`,
      run: async (batch) => {
        await api.updateSpace(project.spaceId, { settings: { leftAsItIsOn: todayKey } }, batch);
        invalidateAll();
        return `Left “${label}” as it is`;
      },
    });
  }

  function archiveSpaceProject(project: QuietProject) {
    const label = quietLabel(project);
    if (project.projectId) {
      const projectId = project.projectId;
      leaveChange.mutate({
        topic: `project:${projectId}:archive`,
        run: async (batch) => {
          await api.updateProject(projectId, { archivedAt: new Date().toISOString() }, batch);
          invalidateAll();
          return `Archived project “${label}”`;
        },
      });
      return;
    }
    leaveChange.mutate({
      topic: `space:${project.spaceId}:archive`,
      run: async (batch) => {
        await api.updateSpace(project.spaceId, { archivedAt: new Date().toISOString() }, batch);
        invalidateAll();
        return `Archived the Space “${label}”`;
      },
    });
  }

  function pauseProject(project: QuietProject) {
    if (!project.projectId) return;
    const projectId = project.projectId;
    const label = quietLabel(project);
    leaveChange.mutate({
      topic: `project:${projectId}:pause`,
      run: async (batch) => {
        await api.updateProject(projectId, { status: "paused" }, batch);
        invalidateAll();
        return `Paused project “${label}”`;
      },
    });
  }

  function deleteSpaceProject(project: QuietProject) {
    if (!project.projectId) return;
    const projectId = project.projectId;
    const label = quietLabel(project);
    leaveChange.mutate({
      topic: `project:${projectId}:delete`,
      run: async (batch) => {
        await api.deleteProject(projectId, batch);
        invalidateAll();
        return `Deleted project “${label}”`;
      },
    });
  }

  return (
    <>
      <Section title="Projects standing still" count={quietProjects.length}>
        <div className={LIST_CARD}>
          {quietProjects.map((project) => {
            const key = quietKey(project);
            const label = quietLabel(project);
            const color = project.projectColor ?? project.spaceColor;
            const isPicking = pickingKey === key;
            const progress = describeProjectProgress(project.doneItems, project.totalItems);
            return (
              <div key={key} className="space-y-3 p-3">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm">
                      {project.projectSlug ? (
                        <Link
                          to="/s/$slug/p/$projectSlug"
                          params={{ slug: project.spaceSlug, projectSlug: project.projectSlug }}
                          className="inline-flex min-w-0 items-center gap-2 font-medium text-ink-primary focus-visible:outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-accent"
                        >
                          <span
                            className="h-2.5 w-2.5 shrink-0 rounded-full"
                            style={{ backgroundColor: color }}
                          />
                          <Bidi className="b4-bidi truncate">{label}</Bidi>
                        </Link>
                      ) : (
                        <Link
                          to="/s/$slug"
                          params={{ slug: project.spaceSlug }}
                          search={{ view: "overview" }}
                          className="inline-flex min-w-0 items-center gap-2 font-medium text-ink-primary focus-visible:outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-accent"
                        >
                          <span
                            className="h-2.5 w-2.5 shrink-0 rounded-full"
                            style={{ backgroundColor: color }}
                          />
                          <Bidi className="b4-bidi truncate">{label}</Bidi>
                        </Link>
                      )}
                      {project.projectName && (
                        <Link
                          to="/s/$slug"
                          params={{ slug: project.spaceSlug }}
                          className="inline-flex items-center gap-1 rounded-full border border-border-subtle bg-surface-card px-1.5 py-0.5 text-2xs text-ink-secondary hover:border-border-strong hover:text-ink-primary"
                        >
                          <span
                            className="h-1.5 w-1.5 shrink-0 rounded-full"
                            style={{ backgroundColor: project.spaceColor }}
                          />
                          <Bidi className="b4-bidi truncate">{project.spaceName}</Bidi>
                        </Link>
                      )}
                      <span className="text-xs text-ink-muted tabular-nums">
                        {progress ?? countOf(project.openItems, "open item")}
                      </span>
                      {project.targetDate && (
                        <span className="text-xs text-ink-muted">
                          · Done by {formatTargetDateLabel(project.targetDate, todayKey, "short")}
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-ink-secondary">
                      {describeQuietProject(project, todayKey)}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      aria-expanded={isPicking}
                      aria-label={`Pick what's next for "${label}"`}
                      onClick={() => setPickingKey(isPicking ? null : key)}
                      className={SECONDARY_BUTTON}
                    >
                      <Compass aria-hidden="true" className="h-3.5 w-3.5" />
                      Pick what's next
                    </button>
                    <button
                      type="button"
                      aria-label={`Leave "${label}" as it is`}
                      title="Asks again after another week without a change"
                      onClick={() => leaveAsIs(project)}
                      className={QUIET_BUTTON}
                    >
                      Leave as is
                    </button>
                    <button
                      type="button"
                      aria-label={`Put away "${label}"`}
                      title="Archive or delete this project"
                      onClick={() => setPuttingAway(project)}
                      className={QUIET_BUTTON}
                    >
                      <Archive aria-hidden="true" className="h-3.5 w-3.5" />
                      Put away...
                    </button>
                  </div>
                </div>
                {isPicking && (
                  <ItemPicker
                    label={`Pick what's next for ${label}`}
                    searchLabel={`Search open items in ${label}`}
                    params={{
                      spaceId: project.spaceId,
                      ...(project.projectId ? { projectId: project.projectId } : {}),
                      topLevelOnly: true,
                    }}
                    canAdd={(item) => item.completedAt === null}
                    emptyText="No open items to pick right now."
                    noMatchText="No open items match this."
                    actions={actions}
                    labelById={labelById}
                    onOpenItem={onOpenItem}
                    onClose={() => setPickingKey(null)}
                    addButtons={(item) => (
                      <>
                        <button
                          type="button"
                          aria-label={`Plan "${item.title}" for today`}
                          onClick={() => {
                            actions.scheduleToday(item);
                            setPickingKey(null);
                          }}
                          className={SECONDARY_BUTTON}
                        >
                          <CalendarCheck aria-hidden="true" className="h-3.5 w-3.5" />
                          Today
                        </button>
                        <SnoozePopover
                          todayKey={todayKey}
                          itemTitle={item.title}
                          withLabel
                          onSelectDate={(dateKey) => {
                            actions.schedule(item, dateKey);
                            setPickingKey(null);
                          }}
                        />
                      </>
                    )}
                  />
                )}
              </div>
            );
          })}
        </div>
      </Section>
      {puttingAway && !puttingAway.projectId && (
        <DeleteSpaceDialog
          space={{ id: puttingAway.spaceId, name: puttingAway.spaceName }}
          onArchive={() => {
            const target = puttingAway;
            setPuttingAway(null);
            archiveSpaceProject(target);
          }}
          onDeleted={() => {
            setPuttingAway(null);
            invalidateAll();
          }}
          onClose={() => setPuttingAway(null)}
        />
      )}
      {puttingAway?.projectId && (
        <Dialog
          title={`Put away “${quietLabel(puttingAway)}”?`}
          onClose={() => setPuttingAway(null)}
          actions={
            <>
              <button
                type="button"
                onClick={() => {
                  const target = puttingAway;
                  setPuttingAway(null);
                  pauseProject(target);
                }}
                className={SECONDARY_BUTTON}
              >
                <Pause className="h-3.5 w-3.5" />
                Pause
              </button>
              <button
                type="button"
                onClick={() => {
                  const target = puttingAway;
                  setPuttingAway(null);
                  archiveSpaceProject(target);
                }}
                className={SECONDARY_BUTTON}
              >
                <Archive className="h-3.5 w-3.5" />
                Archive
              </button>
              <button
                type="button"
                onClick={() => {
                  const target = puttingAway;
                  setPuttingAway(null);
                  deleteSpaceProject(target);
                }}
                className={`${SECONDARY_BUTTON} text-danger`}
              >
                <Trash2 className="h-3.5 w-3.5" />
                Delete
              </button>
            </>
          }
        >
          <p>
            Pause “<Bidi>{quietLabel(puttingAway)}</Bidi>” to take it off the weekly review while
            keeping it visible, archive it to hide it from the sidebar, or delete it to move it to
            the trash (its items stay in {puttingAway.spaceName}).
          </p>
        </Dialog>
      )}
    </>
  );
}

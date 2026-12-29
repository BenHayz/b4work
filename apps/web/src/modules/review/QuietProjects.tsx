import type { BootstrapPayload, QuietProject } from "@b4work/contracts";
import {
  describeProjectProgress,
  describeQuietProject,
  formatTargetDateLabel,
} from "@b4work/contracts/projects";
import { countOf } from "@b4work/contracts/words";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Archive, CalendarCheck, Compass } from "lucide-react";
import { useState } from "react";
import { api } from "../../lib/api.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { useItemActions } from "../../lib/useItemActions.ts";
import { useUndoableChange } from "../../lib/useUndoableChange.ts";
import { useWorkspaceIndex } from "../../lib/useWorkspaceIndex.ts";
import { DeleteSpaceDialog } from "../../space-settings/DeleteSpaceDialog.tsx";
import { Bidi } from "../../ui/BidiText.tsx";
import { QUIET_BUTTON, SECONDARY_BUTTON } from "../../ui/buttonStyles.ts";
import { ItemPicker } from "../../ui/ItemPicker.tsx";
import { LIST_CARD } from "../../ui/listStyles.ts";
import { Section } from "../../ui/Section.tsx";
import { SnoozePopover } from "../../ui/SnoozePopover.tsx";

/** Project Spaces with open work that have had no activity, progress, or planned items for a week. */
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
  const [pickingSpaceId, setPickingSpaceId] = useState<string | null>(null);
  const [deletingProject, setDeletingProject] = useState<QuietProject | null>(null);

  if (quietProjects.length === 0) return null;

  function leaveAsIs(project: QuietProject) {
    leaveChange.mutate({
      topic: `space:${project.spaceId}:leftAsItIsOn`,
      run: async (batch) => {
        await api.updateSpace(project.spaceId, { settings: { leftAsItIsOn: todayKey } }, batch);
        void queryClient.invalidateQueries({ queryKey: queryKeys.weeklyReviewPrefix });
        void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix });
        void queryClient.invalidateQueries({ queryKey: queryKeys.projectsPrefix });
        return `Left “${project.spaceName}” as it is`;
      },
    });
  }

  function archiveProject(project: QuietProject) {
    leaveChange.mutate({
      topic: `space:${project.spaceId}:archive`,
      run: async (batch) => {
        await api.updateSpace(project.spaceId, { archivedAt: new Date().toISOString() }, batch);
        void queryClient.invalidateQueries({ queryKey: queryKeys.weeklyReviewPrefix });
        void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix });
        void queryClient.invalidateQueries({ queryKey: queryKeys.projectsPrefix });
        void queryClient.invalidateQueries({ queryKey: queryKeys.spacesPrefix });
        return `Archived the Space “${project.spaceName}”`;
      },
    });
  }

  return (
    <>
      <Section title="Projects standing still" count={quietProjects.length}>
        <div className={LIST_CARD}>
          {quietProjects.map((project) => {
            const isPicking = pickingSpaceId === project.spaceId;
            const progress = describeProjectProgress(project.doneItems, project.totalItems);
            return (
              <div key={project.spaceId} className="space-y-3 p-3">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm">
                      <Link
                        to="/s/$slug"
                        params={{ slug: project.spaceSlug }}
                        search={{ view: "overview" }}
                        className="inline-flex min-w-0 items-center gap-2 font-medium text-ink-primary focus-visible:outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-accent"
                      >
                        <span
                          className="h-2.5 w-2.5 shrink-0 rounded-full"
                          style={{ backgroundColor: project.spaceColor }}
                        />
                        <Bidi className="b4-bidi truncate">{project.spaceName}</Bidi>
                      </Link>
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
                      aria-label={`Pick what's next for "${project.spaceName}"`}
                      onClick={() => setPickingSpaceId(isPicking ? null : project.spaceId)}
                      className={SECONDARY_BUTTON}
                    >
                      <Compass aria-hidden="true" className="h-3.5 w-3.5" />
                      Pick what's next
                    </button>
                    <button
                      type="button"
                      aria-label={`Leave "${project.spaceName}" as it is`}
                      title="Asks again after another week without a change"
                      onClick={() => leaveAsIs(project)}
                      className={QUIET_BUTTON}
                    >
                      Leave as is
                    </button>
                    <button
                      type="button"
                      aria-label={`Put away "${project.spaceName}"`}
                      title="Archive or delete this project"
                      onClick={() => setDeletingProject(project)}
                      className={QUIET_BUTTON}
                    >
                      <Archive aria-hidden="true" className="h-3.5 w-3.5" />
                      Put away...
                    </button>
                  </div>
                </div>
                {isPicking && (
                  <ItemPicker
                    label={`Pick what's next for ${project.spaceName}`}
                    searchLabel={`Search open items in ${project.spaceName}`}
                    params={{ spaceId: project.spaceId, topLevelOnly: true }}
                    canAdd={(item) => item.completedAt === null}
                    emptyText="No open items to pick right now."
                    noMatchText="No open items match this."
                    actions={actions}
                    labelById={labelById}
                    onOpenItem={onOpenItem}
                    onClose={() => setPickingSpaceId(null)}
                    addButtons={(item) => (
                      <>
                        <button
                          type="button"
                          aria-label={`Plan "${item.title}" for today`}
                          onClick={() => {
                            actions.scheduleToday(item);
                            setPickingSpaceId(null);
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
                            setPickingSpaceId(null);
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
      {deletingProject && (
        <DeleteSpaceDialog
          space={{ id: deletingProject.spaceId, name: deletingProject.spaceName }}
          onArchive={() => {
            const target = deletingProject;
            setDeletingProject(null);
            archiveProject(target);
          }}
          onDeleted={() => {
            setDeletingProject(null);
            void queryClient.invalidateQueries({ queryKey: queryKeys.weeklyReviewPrefix });
            void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix });
            void queryClient.invalidateQueries({ queryKey: queryKeys.projectsPrefix });
            void queryClient.invalidateQueries({ queryKey: queryKeys.spacesPrefix });
          }}
          onClose={() => setDeletingProject(null)}
        />
      )}
    </>
  );
}

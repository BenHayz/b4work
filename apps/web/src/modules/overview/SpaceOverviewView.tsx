import type { Project, ProjectWithProgress, SpaceWithMeta } from "@b4work/contracts";
import { describeWork } from "@b4work/contracts/metrics";
import {
  describeItemsDueAfterTarget,
  describeProjectProgress,
  describeTargetDate,
  isProjectSpace,
} from "@b4work/contracts/projects";
import { countOf } from "@b4work/contracts/words";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  Archive,
  Calendar,
  ChevronDown,
  ChevronRight,
  Flag,
  FolderKanban,
  List,
  Pencil,
  Plus,
  Trash2,
} from "lucide-react";
import { useId, useState } from "react";
import { api } from "../../lib/api.ts";
import { formatHumanDateKey, formatSinceDate, useTodayDateKey } from "../../lib/date.ts";
import { isModuleOn } from "../../lib/modules.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { useSaveSpace } from "../../lib/useSaveSpace.ts";
import { useUndoableChange } from "../../lib/useUndoableChange.ts";
import { ProjectStatusBadge } from "../../projects/ProjectStatusBadge.tsx";
import { SpaceProjectDialog } from "../../projects/SpaceProjectDialog.tsx";
import { spaceSettingsPath } from "../../space-settings/sections.ts";
import { Bidi } from "../../ui/BidiText.tsx";
import { QUIET_BUTTON, SECONDARY_BUTTON } from "../../ui/buttonStyles.ts";
import { DateField } from "../../ui/DateField.tsx";
import { Dialog } from "../../ui/Dialog.tsx";
import { FIELD } from "../../ui/fieldStyles.ts";
import { LoadError } from "../../ui/LoadError.tsx";
import { Menu } from "../../ui/Menu.tsx";
import { Section } from "../../ui/Section.tsx";
import { NeedsMe } from "../agents/NeedsMe.tsx";
import type { SpaceFilters } from "../board/spaceFilters.ts";
import { CycleSummaries } from "../cycles/CycleSummaries.tsx";
import { HabitChecks } from "../habits/HabitChecks.tsx";
import { DoneItems } from "../metrics/DoneItems.tsx";
import { ItemNumbers } from "./ItemNumbers.tsx";
import { LatestPages } from "./LatestPages.tsx";
import { UpNext } from "./UpNext.tsx";

/** What is going on in a Space: what needs someone, what is next, and what got done. */
export default function SpaceOverviewView(props: {
  entry: SpaceWithMeta;
  onOpenItem: (itemId: string) => void;
  /** Opens the list with nothing but these filters. */
  onShowItems: (filters: Partial<SpaceFilters>) => void;
}) {
  const { entry, onOpenItem } = props;
  const { space } = entry;
  const todayKey = useTodayDateKey();
  const targetInputId = useId();
  const { save } = useSaveSpace(space);
  const queryClient = useQueryClient();
  const change = useUndoableChange();
  const [editingTarget, setEditingTarget] = useState(false);
  const [showLateItems, setShowLateItems] = useState(false);
  const [creatingProject, setCreatingProject] = useState(false);
  const [editingProject, setEditingProject] = useState<Project | null>(null);
  const [deletingProject, setDeletingProject] = useState<ProjectWithProgress | null>(null);

  function invalidateProjectCaches(): void {
    void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.spaceProjectsPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.spaceOverviewPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.projectsPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.todayPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.itemsPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.trashPrefix });
  }

  function toggleKind(project: Project): void {
    const nextKind = project.kind === "list" ? "project" : "list";
    change.mutate({
      topic: `project:${project.id}:kind`,
      run: async (options) => {
        await api.updateProject(project.id, { kind: nextKind }, options);
        invalidateProjectCaches();
        return nextKind === "project"
          ? `Turned “${project.name}” into a project`
          : `Converted “${project.name}” back to a list`;
      },
    });
  }

  function archiveList(project: Project): void {
    const noun = project.kind === "list" ? "list" : "project";
    change.mutate({
      topic: `project:${project.id}:archivedAt`,
      run: async (options) => {
        await api.updateProject(project.id, { archivedAt: new Date().toISOString() }, options);
        invalidateProjectCaches();
        return `Archived ${noun} “${project.name}”`;
      },
    });
  }

  function confirmDeleteList(target: ProjectWithProgress): void {
    const { project } = target;
    const noun = project.kind === "list" ? "list" : "project";
    setDeletingProject(null);
    change.mutate({
      topic: `project:${project.id}:delete`,
      run: async (options) => {
        await api.deleteProject(project.id, options);
        invalidateProjectCaches();
        return `Deleted ${noun} “${project.name}”`;
      },
    });
  }

  const { data: bootstrap } = useQuery({
    queryKey: queryKeys.bootstrap(todayKey),
    queryFn: () => api.getBootstrap(todayKey),
  });
  const overviewQuery = useQuery({
    queryKey: queryKeys.spaceOverview(space.id, todayKey),
    queryFn: () => api.getSpaceOverview(space.id, todayKey),
  });
  const overview = overviewQuery.data?.overview;
  if (!overview || !bootstrap) {
    return overviewQuery.isError ? (
      <LoadError
        message="Could not load the overview."
        onRetry={() => void overviewQuery.refetch()}
      />
    ) : (
      <p className="text-sm text-ink-secondary">Loading...</p>
    );
  }

  const { needsMe, activeBlockerCounts, last7Days, cycles, habits, agentInstructions } = overview;
  const { total, doneItems } = last7Days;
  const work = describeWork(total);
  const onShowItems = isModuleOn(entry, "board") ? props.onShowItems : undefined;
  const hasItems = overview.statuses.some(({ items }) => items > 0);
  const isProject = isProjectSpace(space);
  const targetInfo = overview.targetDate ? describeTargetDate(overview.targetDate, todayKey) : null;
  const progressText = describeProjectProgress(overview.progress.done, overview.progress.total);
  const showProjectBar = targetInfo !== null;
  const activeLists = overview.projects ?? [];
  const canArchiveOrDeleteList = activeLists.length > 1;

  function commitTargetDate(nextDate: string | null) {
    const label = nextDate
      ? `Set target date of “${space.name}” to ${formatHumanDateKey(nextDate)}`
      : `Cleared target date of “${space.name}”`;
    setEditingTarget(false);
    setShowLateItems(false);
    save({ settings: { targetDate: nextDate } }, label).catch(() => {});
  }

  return (
    <div className="@container space-y-6">
      {showProjectBar && (
        <section
          aria-label="Project schedule and progress"
          className="space-y-2 rounded-lg border border-border-subtle bg-surface-elevated px-3.5 py-2.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm text-ink-secondary">
              {progressText && (
                <span className="font-medium text-ink-primary tabular-nums">{progressText}</span>
              )}
              {progressText && targetInfo && <span aria-hidden="true">·</span>}
              {targetInfo ? (
                <>
                  <span className="inline-flex items-center gap-1.5 text-ink-primary">
                    <Flag
                      aria-hidden="true"
                      className="h-3.5 w-3.5 shrink-0"
                      style={{ color: space.color }}
                    />
                    {targetInfo.label}
                  </span>
                  <span aria-hidden="true">·</span>
                  {overview.dueAfterTargetCount > 0 ? (
                    <button
                      type="button"
                      aria-expanded={showLateItems}
                      onClick={() => setShowLateItems((open) => !open)}
                      className="inline-flex items-center gap-1 rounded text-ink-primary underline decoration-border-strong underline-offset-2 focus-visible:outline-hidden hover:decoration-ink-primary focus-visible:ring-2 focus-visible:ring-accent"
                    >
                      {showLateItems ? (
                        <ChevronDown aria-hidden="true" className="h-3.5 w-3.5 text-ink-muted" />
                      ) : (
                        <ChevronRight aria-hidden="true" className="h-3.5 w-3.5 text-ink-muted" />
                      )}
                      {describeItemsDueAfterTarget(overview.dueAfterTargetCount)}
                    </button>
                  ) : (
                    <span>{describeItemsDueAfterTarget(0)}</span>
                  )}
                </>
              ) : (
                !progressText && <span>No items yet</span>
              )}
            </div>
            {isProject && !editingTarget && (
              <button type="button" onClick={() => setEditingTarget(true)} className={QUIET_BUTTON}>
                <Calendar aria-hidden="true" className="h-3.5 w-3.5" />
                {overview.targetDate ? "Change day" : "Set target date"}
              </button>
            )}
          </div>
          {editingTarget && isProject && (
            <div className="flex flex-wrap items-center gap-2 border-t border-border-subtle pt-2 text-xs text-ink-secondary">
              <label htmlFor={targetInputId}>Done by</label>
              <div className="w-44 max-w-full">
                <DateField
                  id={targetInputId}
                  opensItself
                  value={overview.targetDate ?? ""}
                  onCommit={commitTargetDate}
                  className={FIELD}
                />
              </div>
              {overview.targetDate && (
                <button
                  type="button"
                  onClick={() => commitTargetDate(null)}
                  className={QUIET_BUTTON}
                >
                  Clear
                </button>
              )}
              <button
                type="button"
                onClick={() => setEditingTarget(false)}
                className={QUIET_BUTTON}
              >
                Done
              </button>
            </div>
          )}
          {showLateItems && overview.dueAfterTargetItems.length > 0 && (
            <ul className="divide-y divide-border-subtle border-t border-border-subtle pt-1 text-xs">
              {overview.dueAfterTargetItems.map((item) => (
                <li key={item.id} className="flex items-center justify-between gap-3 py-1.5">
                  <button
                    type="button"
                    onClick={() => onOpenItem(item.id)}
                    className="min-w-0 truncate text-left text-ink-primary focus-visible:outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-accent"
                  >
                    <Bidi className="b4-bidi">{item.title}</Bidi>
                    {item.parentTitle && (
                      <span className="text-ink-muted">
                        {" "}
                        · <Bidi className="b4-bidi">{item.parentTitle}</Bidi>
                      </span>
                    )}
                  </button>
                  <span className="shrink-0 text-ink-secondary tabular-nums">
                    Due {formatSinceDate(item.dueAt.slice(0, 10), todayKey)}
                  </span>
                </li>
              ))}
              {overview.dueAfterTargetCount > overview.dueAfterTargetItems.length && (
                <li className="py-1 text-ink-muted">
                  And {overview.dueAfterTargetCount - overview.dueAfterTargetItems.length} more
                </li>
              )}
            </ul>
          )}
        </section>
      )}
      {hasItems && <ItemNumbers overview={overview} onShowItems={onShowItems} />}
      <div className="grid items-start gap-6 @3xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] @3xl:gap-8">
        <div className="min-w-0 space-y-6">
          <NeedsMe
            bootstrap={bootstrap}
            spaceId={space.id}
            waiting={{
              data: {
                items: needsMe,
                total: overview.needsMeTotal,
                activeBlockerCounts,
              },
              isError: false,
              refetch: overviewQuery.refetch,
            }}
            onShowAll={
              onShowItems && (() => onShowItems({ waitingOn: ["me"], showCompleted: false }))
            }
            onOpenItem={onOpenItem}
          />
          {hasItems ? (
            <UpNext
              entry={entry}
              overview={overview}
              bootstrap={bootstrap}
              onOpenItem={onOpenItem}
              onShowOpenItems={onShowItems && (() => onShowItems({ showCompleted: false }))}
            />
          ) : (
            <Section title="Items">
              <p className="text-sm text-ink-secondary">No items yet. Add the first one above.</p>
            </Section>
          )}
          {work.length > 0 && (
            <Section title="In the last 7 days">
              <p className="text-sm text-ink-secondary">{work.join(" · ")}</p>
              {doneItems.length > 0 && (
                <DoneItems
                  items={doneItems}
                  total={total.itemsDone}
                  atFirst={5}
                  todayKey={todayKey}
                  onOpenItem={onOpenItem}
                />
              )}
            </Section>
          )}
        </div>
        <div className="min-w-0 space-y-6">
          <Section
            title="Lists"
            action={
              <button
                type="button"
                onClick={() => setCreatingProject(true)}
                className={QUIET_BUTTON}
              >
                <Plus className="h-3.5 w-3.5" />
                New list
              </button>
            }
          >
            {activeLists.length > 0 ? (
              <ul className="divide-y divide-border-subtle rounded-lg border border-border-subtle bg-surface-elevated">
                {activeLists.map((listEntry) => {
                  const { project } = listEntry;
                  const trackedAsProject = project.kind === "project";
                  const progress = trackedAsProject
                    ? describeProjectProgress(listEntry.doneItems, listEntry.totalItems)
                    : null;
                  const target =
                    trackedAsProject && project.targetDate
                      ? describeTargetDate(project.targetDate, todayKey, { style: "short" })
                      : null;
                  const noun = trackedAsProject ? "project" : "list";
                  return (
                    <li key={project.id} className="p-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <Link
                          to="/s/$slug/p/$projectSlug"
                          params={{ slug: space.slug, projectSlug: project.slug }}
                          className="flex min-w-0 flex-1 items-center gap-2 rounded text-xs font-medium text-ink-primary focus-visible:outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-accent"
                        >
                          {trackedAsProject ? (
                            <FolderKanban
                              aria-hidden="true"
                              className="h-3.5 w-3.5 shrink-0"
                              style={{ color: project.color }}
                            />
                          ) : (
                            <List
                              aria-hidden="true"
                              className="h-3.5 w-3.5 shrink-0"
                              style={{ color: project.color }}
                            />
                          )}
                          <Bidi className="b4-bidi truncate">{project.name}</Bidi>
                        </Link>
                        <div className="flex shrink-0 items-center gap-1.5">
                          {trackedAsProject && <ProjectStatusBadge status={project.status} />}
                          <Menu
                            label={`Options for ${noun} "${project.name}"`}
                            groups={[
                              {
                                entries: [
                                  {
                                    label: "Edit",
                                    icon: Pencil,
                                    onSelect: () => setEditingProject(project),
                                  },
                                  {
                                    label: trackedAsProject
                                      ? "Convert back to list"
                                      : "Turn into a project",
                                    icon: trackedAsProject ? List : FolderKanban,
                                    onSelect: () => toggleKind(project),
                                  },
                                  ...(canArchiveOrDeleteList
                                    ? [
                                        {
                                          label: "Archive",
                                          icon: Archive,
                                          onSelect: () => archiveList(project),
                                        },
                                      ]
                                    : []),
                                ],
                              },
                              ...(canArchiveOrDeleteList
                                ? [
                                    {
                                      entries: [
                                        {
                                          label: `Delete ${noun}`,
                                          icon: Trash2,
                                          danger: true,
                                          onSelect: () => setDeletingProject(listEntry),
                                        },
                                      ],
                                    },
                                  ]
                                : []),
                            ]}
                          />
                        </div>
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-x-2 text-2xs text-ink-muted tabular-nums">
                        {trackedAsProject ? (
                          <>
                            <span>{progress ?? "No items yet"}</span>
                            {target && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span>{target.label}</span>
                              </>
                            )}
                          </>
                        ) : (
                          <span>
                            {listEntry.openItems > 0
                              ? countOf(listEntry.openItems, "open item")
                              : "No open items"}
                          </span>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="text-xs text-ink-secondary">No lists yet.</p>
            )}
          </Section>
          {cycles.length > 0 && (
            <Section title="Cycles">
              <CycleSummaries
                cycles={cycles.map(({ cycle, ...counts }) => ({
                  ...cycle,
                  ...counts,
                  spaceName: space.name,
                  spaceSlug: space.slug,
                  spaceColor: space.color,
                }))}
              />
            </Section>
          )}
          {habits.some((entry) => !entry.onBreak) && (
            <Section title="Habits">
              <HabitChecks habits={habits.filter((entry) => !entry.onBreak)} dateKey={todayKey} />
            </Section>
          )}
          {isModuleOn(entry, "pages") && (
            <LatestPages space={space} pages={overview.pages} total={overview.pagesTotal} />
          )}
          {isModuleOn(entry, "agents") && (
            <Section
              title="Instructions for agents"
              action={
                <Link to={spaceSettingsPath(space.slug, "agents")} className={QUIET_BUTTON}>
                  <Pencil className="h-3.5 w-3.5" />
                  {agentInstructions ? "Edit" : "Write some"}
                </Link>
              }
            >
              {agentInstructions ? (
                <p className="b4-bidi line-clamp-6 text-sm break-words whitespace-pre-wrap text-ink-secondary">
                  {agentInstructions}
                </p>
              ) : (
                <p className="text-sm text-ink-secondary">
                  None yet. Say what agents should know before they work here, such as what to leave
                  alone.
                </p>
              )}
            </Section>
          )}
        </div>
      </div>
      {creatingProject && (
        <SpaceProjectDialog
          spaceId={space.id}
          spaceName={space.name}
          defaultColor={space.color}
          defaultKind="list"
          onClose={() => setCreatingProject(false)}
        />
      )}
      {editingProject && (
        <SpaceProjectDialog
          spaceId={space.id}
          spaceName={space.name}
          project={editingProject}
          onClose={() => setEditingProject(null)}
        />
      )}
      {deletingProject && (
        <Dialog
          title={`Delete ${deletingProject.project.kind === "list" ? "list" : "project"} “${deletingProject.project.name}”?`}
          onClose={() => setDeletingProject(null)}
          actions={
            <button
              type="button"
              onClick={() => confirmDeleteList(deletingProject)}
              className={`${SECONDARY_BUTTON} text-danger`}
            >
              Delete {deletingProject.project.kind === "list" ? "list" : "project"}
            </button>
          }
        >
          <p>
            Moves “<Bidi>{deletingProject.project.name}</Bidi>”
            {deletingProject.totalItems > 0
              ? ` and its ${countOf(deletingProject.totalItems, "item")}`
              : ""}{" "}
            to the trash. You can undo right away or restore{" "}
            {deletingProject.totalItems > 0 ? "them" : "it"} from Trash later.
          </p>
        </Dialog>
      )}
    </div>
  );
}

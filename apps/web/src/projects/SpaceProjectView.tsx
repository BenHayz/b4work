import type {
  BootstrapPayload,
  BootstrapSpaceProject,
  Label,
  PinnedEntry,
  ProjectStatus,
  SpaceWithMeta,
  Status,
} from "@b4work/contracts";
import {
  describeItemsDueAfterTarget,
  describeProjectProgress,
  describeTargetDate,
  PROJECT_STATUS_LABELS,
  PROJECT_STATUSES,
} from "@b4work/contracts/projects";
import { countOf } from "@b4work/contracts/words";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  Archive,
  ArchiveRestore,
  Calendar,
  ChevronRight,
  Flag,
  FolderKanban,
  Kanban,
  List,
  Pencil,
  Table2,
  Trash2,
} from "lucide-react";
import { Suspense, startTransition, useId, useMemo, useRef, useState } from "react";
import { api } from "../lib/api.ts";
import { formatHumanDateKey, getLocalDateKey, useTodayDateKey } from "../lib/date.ts";
import { readItemTemplates } from "../lib/itemTemplates.ts";
import { lazyRetry } from "../lib/lazyRetry.tsx";
import { queryKeys } from "../lib/queryKeys.ts";
import { readStored, writeStored } from "../lib/useStoredState.ts";
import { useUndoableChange } from "../lib/useUndoableChange.ts";
import { AddItemForm } from "../modules/board/AddItemForm.tsx";
import { ArchiveDoneDialog } from "../modules/board/ArchiveDoneDialog.tsx";
import { SpaceFilterBar } from "../modules/board/SpaceFilterBar.tsx";
import { useSpaceFilters } from "../modules/board/useSpaceFilters.ts";
import { useSpaceItems } from "../modules/board/useSpaceItems.ts";
import { Bidi } from "../ui/BidiText.tsx";
import { QUIET_BUTTON, SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { DateField } from "../ui/DateField.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { ErrorBoundary } from "../ui/ErrorBoundary.tsx";
import { FIELD } from "../ui/fieldStyles.ts";
import { Menu } from "../ui/Menu.tsx";
import { SpaceProjectDialog } from "./SpaceProjectDialog.tsx";

const BoardListView = lazyRetry(() => import("../modules/board/BoardListView.tsx"));
const BoardKanbanView = lazyRetry(() => import("../modules/board/BoardKanbanView.tsx"));
const BoardTableView = lazyRetry(() => import("../modules/board/BoardTableView.tsx"));

const PROJECT_VIEWS = [
  { id: "list", label: "List", icon: List, component: BoardListView },
  { id: "kanban", label: "Board", icon: Kanban, component: BoardKanbanView },
  { id: "table", label: "Table", icon: Table2, component: BoardTableView },
] as const;

type ProjectViewId = (typeof PROJECT_VIEWS)[number]["id"];

const lastProjectViewKey = (projectId: string) => `b4work-project-view:${projectId}`;

export function SpaceProjectView(props: {
  entry: SpaceWithMeta;
  project: BootstrapSpaceProject;
  spaces: SpaceWithMeta[];
  labels: Label[];
  pins?: PinnedEntry[];
  hasActiveFocus?: boolean;
  dailyCapacityMinutes?: number | null;
  onProjectDeleted: () => void;
  onProjectRenamed?: (nextSlug: string) => void;
  onOpenItem: (itemId: string) => void;
}) {
  const { entry, project } = props;
  const { space, statuses, modules } = entry;
  const todayKey = useTodayDateKey();
  const queryClient = useQueryClient();
  const change = useUndoableChange();
  const targetInputId = useId();
  const statusSelectId = useId();

  const [viewId, setViewId] = useState<ProjectViewId>(() => {
    const stored = String(readStored(lastProjectViewKey(project.id)) ?? "list");
    return PROJECT_VIEWS.some((v) => v.id === stored) ? (stored as ProjectViewId) : "list";
  });
  const [editingTarget, setEditingTarget] = useState(false);
  const targetButtonRef = useRef<HTMLButtonElement | null>(null);
  const [editingDialog, setEditingDialog] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [showOlderCompleted, setShowOlderCompleted] = useState(false);
  const [archiveStatus, setArchiveStatus] = useState<Status | null>(null);
  const [optionsSlot, setOptionsSlot] = useState<HTMLElement | null>(null);

  const isEnabled = (moduleId: string) =>
    modules.some((m) => m.manifest.id === moduleId && m.effectiveEnabled);
  const agentsEnabled = isEnabled("agents");
  const customFieldsEnabled = isEnabled("custom_fields");
  const cyclesEnabled = isEnabled("cycles");

  const labels = useMemo(
    () => props.labels.filter((l) => l.spaceId === null || l.spaceId === space.id),
    [props.labels, space.id],
  );
  const itemTemplates = useMemo(() => readItemTemplates(space), [space]);

  const cyclesQuery = useQuery({
    queryKey: queryKeys.spaceCycles(space.id),
    queryFn: () => api.listCycles(space.id),
    enabled: cyclesEnabled,
  });
  const cycles = cyclesEnabled ? (cyclesQuery.data?.cycles ?? []) : [];
  const cyclesLoaded = !cyclesEnabled || cyclesQuery.isSuccess;

  const projectsQuery = useQuery({
    queryKey: [...queryKeys.spaceProjects(space.id), "with-archived"],
    queryFn: () => api.listSpaceProjects(space.id, { includeArchived: true, includeClosed: true }),
  });
  const liveProgress = projectsQuery.data?.projects.find((p) => p.project.id === project.id);
  const doneItems = liveProgress?.doneItems ?? project.doneItems;
  const totalItems = liveProgress?.totalItems ?? project.totalItems;
  const openItems = liveProgress?.openItems ?? project.openItems;
  const inProgressItems = liveProgress?.inProgressItems ?? project.inProgressItems;
  const dueAfterTargetCount = liveProgress?.dueAfterTargetCount ?? 0;

  const closedStatusIds = useMemo(
    () =>
      new Set(
        statuses.filter((st) => st.group === "done" || st.group === "canceled").map((st) => st.id),
      ),
    [statuses],
  );
  const statusGroupById = useMemo(
    () => new Map(statuses.map((st) => [st.id, st.group])),
    [statuses],
  );
  const doneStatusIds = useMemo(
    () => new Set(statuses.filter((st) => st.group === "done").map((st) => st.id)),
    [statuses],
  );

  const filtering = useSpaceFilters(entry, labels, {
    cycles,
    cyclesLoaded,
    storageKeyOverride: `b4work-project-filters:${project.id}`,
  });

  const scopedFilters = useMemo(
    () => ({ ...filtering.filters, projectIds: [project.id] }),
    [filtering.filters, project.id],
  );
  const scopedFiltering = useMemo(
    () => ({ ...filtering, filters: scopedFilters }),
    [filtering, scopedFilters],
  );

  const found = useSpaceItems(
    space.id,
    scopedFilters,
    true,
    closedStatusIds,
    viewId === "table" ? filtering.sort : undefined,
    {
      allowSubtasks: viewId === "list" || viewId === "table",
      statusGroupById,
      doneStatusIds,
      showOlderCompleted,
      cycles: cyclesEnabled && cyclesQuery.isSuccess ? cycles : undefined,
      queryKeyOverride: queryKeys.projectItems(space.id, project.id),
    },
  );

  const bootstrapCache = useQuery<BootstrapPayload>({
    queryKey: queryKeys.bootstrap(todayKey),
    queryFn: () => api.getBootstrap(todayKey),
    enabled: false,
  });
  const hasActiveFocus = props.hasActiveFocus ?? Boolean(bootstrapCache.data?.activeFocusSession);
  const dailyCapacityMinutes =
    props.dailyCapacityMinutes !== undefined
      ? props.dailyCapacityMinutes
      : (bootstrapCache.data?.dailyCapacityMinutes ?? null);

  function invalidateProjectCaches(): void {
    void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.spaceProjectsPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.spaceOverviewPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.projectsPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.todayPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.itemsPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.trashPrefix });
  }

  function updateStatus(nextStatus: ProjectStatus): void {
    if (nextStatus === project.status) return;
    change.mutate({
      topic: `project:${project.id}:status`,
      run: async (options) => {
        await api.updateProject(project.id, { status: nextStatus }, options);
        invalidateProjectCaches();
        return `Set “${project.name}” to ${PROJECT_STATUS_LABELS[nextStatus]}`;
      },
    });
  }

  function closeTargetEditor(): void {
    setEditingTarget(false);
    requestAnimationFrame(() => targetButtonRef.current?.focus());
  }

  function updateTargetDate(nextDate: string | null): void {
    closeTargetEditor();
    if ((nextDate ?? null) === (project.targetDate ?? null)) return;
    change.mutate({
      topic: `project:${project.id}:targetDate`,
      run: async (options) => {
        await api.updateProject(project.id, { targetDate: nextDate }, options);
        invalidateProjectCaches();
        return nextDate
          ? `Set target date of “${project.name}” to ${formatHumanDateKey(nextDate)}`
          : `Cleared target date of “${project.name}”`;
      },
    });
  }

  function toggleKind(): void {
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

  function toggleArchive(): void {
    const nextArchivedAt = project.archivedAt ? null : new Date().toISOString();
    const noun = project.kind === "list" ? "list" : "project";
    change.mutate({
      topic: `project:${project.id}:archivedAt`,
      run: async (options) => {
        await api.updateProject(project.id, { archivedAt: nextArchivedAt }, options);
        invalidateProjectCaches();
        return nextArchivedAt
          ? `Archived ${noun} “${project.name}”`
          : `Unarchived ${noun} “${project.name}”`;
      },
    });
  }

  function deleteProject(): void {
    setConfirmingDelete(false);
    const noun = project.kind === "list" ? "list" : "project";
    change.mutate({
      topic: `project:${project.id}:delete`,
      run: async (options) => {
        await api.deleteProject(project.id, options);
        invalidateProjectCaches();
        props.onProjectDeleted();
        return `Deleted ${noun} “${project.name}”`;
      },
    });
  }

  const isProject = project.kind === "project";
  const noun = isProject ? "project" : "list";
  const activeListCount = (entry.projects ?? []).filter((p) => p.archivedAt === null).length;
  const canArchiveOrDelete = project.archivedAt !== null || activeListCount > 1;
  const activeView = PROJECT_VIEWS.find((v) => v.id === viewId) ?? PROJECT_VIEWS[0];
  const progressText = describeProjectProgress(doneItems, totalItems);
  const progressPct = totalItems > 0 ? Math.round((doneItems / totalItems) * 100) : 0;
  const targetInfo =
    isProject && project.targetDate ? describeTargetDate(project.targetDate, todayKey) : null;
  const archivedDay = project.archivedAt
    ? formatHumanDateKey(getLocalDateKey(new Date(project.archivedAt)))
    : null;

  return (
    <div className="mx-auto max-w-6xl space-y-4">
      <header className="space-y-3">
        <nav
          aria-label="Breadcrumb"
          className="flex items-center gap-1.5 text-xs text-ink-secondary"
        >
          <Link
            to="/s/$slug"
            params={{ slug: space.slug }}
            className="inline-flex items-center gap-1.5 rounded px-1 py-0.5 focus-visible:outline-hidden hover:bg-surface-hover hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent"
          >
            <span
              className="h-2 w-2 shrink-0 rounded-full"
              style={{ backgroundColor: space.color }}
            />
            <Bidi className="b4-bidi">{space.name}</Bidi>
          </Link>
          <ChevronRight aria-hidden="true" className="h-3.5 w-3.5 text-ink-muted" />
          <span className="b4-bidi truncate font-medium text-ink-primary">{project.name}</span>
        </nav>

        {Boolean(project.archivedAt) && (
          <div
            role="note"
            className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border-strong bg-surface-elevated px-3.5 py-2.5 text-xs text-ink-secondary"
          >
            <div className="flex min-w-0 items-center gap-2">
              <Archive className="h-4 w-4 shrink-0 text-ink-muted" />
              <span>
                Archived{archivedDay ? ` on ${archivedDay}` : ""}. Hidden from the sidebar and list
                pickers; its items stay in {space.name}.
              </span>
            </div>
            <button type="button" onClick={toggleArchive} className={SECONDARY_BUTTON}>
              <ArchiveRestore className="h-3.5 w-3.5" />
              Unarchive
            </button>
          </div>
        )}

        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 flex-1 space-y-1">
            <h1 className="flex items-center gap-2.5 text-xl font-semibold text-ink-primary">
              {isProject ? (
                <FolderKanban
                  aria-hidden="true"
                  className="h-5 w-5 shrink-0"
                  style={{ color: project.color }}
                />
              ) : (
                <List
                  aria-hidden="true"
                  className="h-5 w-5 shrink-0"
                  style={{ color: project.color }}
                />
              )}
              <span className="b4-bidi min-w-0 break-words">{project.name}</span>
            </h1>
            {project.description && (
              <p className="b4-bidi text-xs text-ink-secondary">{project.description}</p>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {isProject ? (
              <>
                <label htmlFor={statusSelectId} className="sr-only">
                  Project status
                </label>
                <select
                  id={statusSelectId}
                  aria-label="Project status"
                  value={project.status}
                  onChange={(e) => updateStatus(e.target.value as ProjectStatus)}
                  className="rounded-md border border-border-subtle bg-surface-card px-2.5 py-1.5 text-xs font-medium text-ink-primary focus-visible:outline-hidden focus-visible:border-accent focus-visible:ring-2 focus-visible:ring-accent/40"
                >
                  {PROJECT_STATUSES.map((value) => (
                    <option key={value} value={value}>
                      {PROJECT_STATUS_LABELS[value]}
                    </option>
                  ))}
                </select>
              </>
            ) : (
              <button type="button" onClick={toggleKind} className={SECONDARY_BUTTON}>
                <FolderKanban className="h-3.5 w-3.5" />
                Turn into a project
              </button>
            )}
            <button
              type="button"
              onClick={() => setEditingDialog(true)}
              className={SECONDARY_BUTTON}
            >
              <Pencil className="h-3.5 w-3.5" />
              Edit
            </button>
            <Menu
              label={`Options for ${noun} "${project.name}"`}
              groups={[
                {
                  entries: [
                    {
                      label: isProject ? "Convert back to list" : "Turn into a project",
                      icon: isProject ? List : FolderKanban,
                      onSelect: toggleKind,
                    },
                    ...(canArchiveOrDelete
                      ? [
                          {
                            label: project.archivedAt ? "Unarchive" : "Archive",
                            icon: project.archivedAt ? ArchiveRestore : Archive,
                            onSelect: toggleArchive,
                          },
                        ]
                      : []),
                  ],
                },
                ...(canArchiveOrDelete
                  ? [
                      {
                        entries: [
                          {
                            label: `Delete ${noun}`,
                            icon: Trash2,
                            danger: true,
                            onSelect: () => setConfirmingDelete(true),
                          },
                        ],
                      },
                    ]
                  : []),
              ]}
            />
          </div>
        </div>

        {isProject && (
          <section
            aria-label="Project progress and schedule"
            className="space-y-2 rounded-lg border border-border-subtle bg-surface-elevated px-3.5 py-2.5"
          >
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-secondary">
                <span className="font-medium text-ink-primary tabular-nums">
                  {progressText ?? "No items yet"}
                </span>
                {openItems > 0 && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="tabular-nums">{countOf(openItems, "open item")}</span>
                  </>
                )}
                {inProgressItems > 0 && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="tabular-nums">{inProgressItems} in progress</span>
                  </>
                )}
                {targetInfo && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="inline-flex items-center gap-1.5 text-ink-primary">
                      <Flag
                        aria-hidden="true"
                        className="h-3.5 w-3.5 shrink-0"
                        style={{ color: project.color }}
                      />
                      {targetInfo.label}
                    </span>
                    {dueAfterTargetCount > 0 && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="text-warning">
                          {describeItemsDueAfterTarget(dueAfterTargetCount)}
                        </span>
                      </>
                    )}
                  </>
                )}
              </div>
              {!editingTarget && (
                <button
                  ref={targetButtonRef}
                  type="button"
                  onClick={() => setEditingTarget(true)}
                  className={QUIET_BUTTON}
                >
                  <Calendar aria-hidden="true" className="h-3.5 w-3.5" />
                  {project.targetDate ? "Change target date" : "Set target date"}
                </button>
              )}
            </div>

            <div
              aria-hidden="true"
              className="h-1.5 w-full overflow-hidden rounded-full bg-surface-card"
            >
              <div
                className="h-full rounded-full transition-[width]"
                style={{ width: `${progressPct}%`, backgroundColor: project.color }}
              />
            </div>

            {editingTarget && (
              <div className="flex flex-wrap items-center gap-2 border-t border-border-subtle pt-2 text-xs text-ink-secondary">
                <label htmlFor={targetInputId}>Done by</label>
                <div className="w-44 max-w-full">
                  <DateField
                    id={targetInputId}
                    opensItself
                    value={project.targetDate ?? ""}
                    onCommit={updateTargetDate}
                    className={FIELD}
                  />
                </div>
                {project.targetDate && (
                  <button
                    type="button"
                    onClick={() => updateTargetDate(null)}
                    className={QUIET_BUTTON}
                  >
                    Clear
                  </button>
                )}
                <button type="button" onClick={closeTargetEditor} className={QUIET_BUTTON}>
                  Done
                </button>
              </div>
            )}
          </section>
        )}

        <fieldset
          aria-label={isProject ? "Project views" : "List views"}
          className="flex min-w-0 overflow-x-auto border-b border-border-subtle text-xs"
        >
          {PROJECT_VIEWS.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              aria-pressed={id === viewId}
              onClick={() => {
                if (id === viewId) return;
                writeStored(lastProjectViewKey(project.id), id);
                startTransition(() => setViewId(id));
              }}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-t border-b-0 px-3 pt-2 pb-[10px] font-medium text-ink-secondary focus-visible:outline-hidden forced-colors:focus-visible:-outline-offset-2 hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset aria-pressed:border-b-2 aria-pressed:border-accent aria-pressed:pb-2 aria-pressed:text-ink-primary forced-colors:aria-pressed:border-b-[3px] forced-colors:aria-pressed:border-[Highlight] forced-colors:aria-pressed:pb-[7px] forced-colors:aria-pressed:font-semibold"
            >
              <Icon className="h-3.5 w-3.5" />
              {label}
            </button>
          ))}
        </fieldset>
      </header>

      <AddItemForm
        entry={entry}
        project={{ id: project.id, name: project.name }}
        labels={labels}
        templates={itemTemplates}
        agentsEnabled={agentsEnabled}
        filtering={filtering}
      />

      <SpaceFilterBar
        filtering={filtering}
        statuses={statuses}
        labels={labels}
        projects={entry.projects}
        hideProjectFilter
        cycles={cycles}
        cyclesEnabled={cyclesEnabled}
        cyclesLoaded={cyclesLoaded}
        showAgent={agentsEnabled}
        counts={found.isLoaded ? found.counts : undefined}
        optionsRef={setOptionsSlot}
      />

      {found.isLoaded && (found.hasMissingOpenItems || found.retry) && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border-subtle bg-surface-elevated px-3 py-2 text-xs text-ink-secondary">
          <span>
            Showing {found.items.length} of {found.count} items
          </span>
          {found.retry ? (
            <button type="button" onClick={() => void found.retry?.()} className={SECONDARY_BUTTON}>
              Could not load more. Try again
            </button>
          ) : (
            <button
              type="button"
              disabled={found.isLoadingMore}
              onClick={found.loadMore}
              className={SECONDARY_BUTTON}
            >
              {found.isLoadingMore ? "Loading..." : `Load more (${found.remaining} remaining)`}
            </button>
          )}
        </div>
      )}

      {!found.isLoaded && found.retry ? (
        <p className="rounded-lg border border-border-subtle bg-surface-elevated p-6 text-sm text-ink-secondary">
          Could not load the items of this project.{" "}
          <button
            type="button"
            onClick={() => void found.retry?.()}
            className="text-link underline"
          >
            Try again
          </button>
        </p>
      ) : !found.isLoaded ? (
        <p className="rounded-lg border border-border-subtle bg-surface-elevated p-6 text-sm text-ink-secondary">
          Loading items...
        </p>
      ) : (
        <ErrorBoundary key={activeView.id} label={activeView.label}>
          <Suspense
            fallback={
              <p className="rounded-lg border border-border-subtle bg-surface-elevated p-6 text-sm text-ink-secondary">
                Loading {activeView.label}...
              </p>
            }
          >
            <activeView.component
              space={entry}
              allSpaces={props.spaces}
              labels={labels}
              pins={props.pins}
              items={found.items}
              groupCounts={found.groupCounts}
              hiddenCompletedCount={found.hiddenCompletedCount}
              hiddenCompletedByStatus={found.hiddenCompletedByStatus}
              recentCompletedCutoff={found.recentCompletedCutoff}
              showOlderCompleted={showOlderCompleted}
              onShowOlderCompleted={() => setShowOlderCompleted(true)}
              onArchiveDone={setArchiveStatus}
              hasLoadError={Boolean(found.retry)}
              onLoadGroupMore={found.loadGroupMore}
              isLoadingMore={found.isLoadingMore}
              loadingGroupKeys={found.loadingGroupKeys}
              subtaskCounts={found.subtaskCounts}
              activeBlockerCounts={found.activeBlockerCounts}
              activeBlockingCounts={found.activeBlockingCounts}
              customFieldsEnabled={customFieldsEnabled}
              todayEnabled={isEnabled("today")}
              hasActiveFocus={hasActiveFocus}
              dailyCapacityMinutes={dailyCapacityMinutes}
              agentsEnabled={agentsEnabled}
              filtering={scopedFiltering}
              cycles={cycles}
              cyclesEnabled={cyclesEnabled}
              optionsSlot={optionsSlot}
              onOpenItem={props.onOpenItem}
            />
          </Suspense>
        </ErrorBoundary>
      )}

      {archiveStatus && (
        <ArchiveDoneDialog
          entry={entry}
          status={archiveStatus}
          project={{ id: project.id, name: project.name }}
          onClose={() => setArchiveStatus(null)}
        />
      )}

      {editingDialog && (
        <SpaceProjectDialog
          spaceId={space.id}
          spaceName={space.name}
          project={{
            id: project.id,
            name: project.name,
            description: project.description,
            color: project.color,
            kind: project.kind,
            status: project.status,
            targetDate: project.targetDate,
            version: project.version,
          }}
          onSaved={(updated) => {
            if (updated.slug !== project.slug) {
              props.onProjectRenamed?.(updated.slug);
            }
          }}
          onClose={() => setEditingDialog(false)}
        />
      )}

      {confirmingDelete && (
        <Dialog
          title={`Delete ${noun} “${project.name}”?`}
          onClose={() => setConfirmingDelete(false)}
          actions={
            <button
              type="button"
              onClick={deleteProject}
              className={`${SECONDARY_BUTTON} text-danger`}
            >
              Delete {noun}
            </button>
          }
        >
          <p>
            Moves “<Bidi>{project.name}</Bidi>”
            {totalItems > 0 ? ` and its ${countOf(totalItems, "item")}` : ""} to the trash. You can
            undo right away or restore {totalItems > 0 ? "them" : "it"} from Trash later.
          </p>
        </Dialog>
      )}
    </div>
  );
}

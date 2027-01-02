import type {
  BootstrapPayload,
  BootstrapSpaceList,
  Label,
  PinnedEntry,
  SpaceWithMeta,
  Status,
} from "@b4work/contracts";
import { describeListProgress } from "@b4work/contracts/lists";
import { countOf } from "@b4work/contracts/words";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  Archive,
  ArchiveRestore,
  ChevronRight,
  Kanban,
  List,
  Pencil,
  Table2,
  Trash2,
} from "lucide-react";
import { Suspense, startTransition, useMemo, useState } from "react";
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
import { SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { Dialog } from "../ui/Dialog.tsx";
import { ErrorBoundary } from "../ui/ErrorBoundary.tsx";
import { Menu } from "../ui/Menu.tsx";
import { SpaceListDialog } from "./SpaceListDialog.tsx";

const BoardListView = lazyRetry(() => import("../modules/board/BoardListView.tsx"));
const BoardKanbanView = lazyRetry(() => import("../modules/board/BoardKanbanView.tsx"));
const BoardTableView = lazyRetry(() => import("../modules/board/BoardTableView.tsx"));

const LIST_VIEWS = [
  { id: "list", label: "List", icon: List, component: BoardListView },
  { id: "kanban", label: "Board", icon: Kanban, component: BoardKanbanView },
  { id: "table", label: "Table", icon: Table2, component: BoardTableView },
] as const;

type ListViewId = (typeof LIST_VIEWS)[number]["id"];

const lastListViewKey = (listId: string) => `b4work-list-view:${listId}`;

export function SpaceListView(props: {
  entry: SpaceWithMeta;
  list: BootstrapSpaceList;
  spaces: SpaceWithMeta[];
  labels: Label[];
  pins?: PinnedEntry[];
  hasActiveFocus?: boolean;
  dailyCapacityMinutes?: number | null;
  initialSearchText?: string;
  onChangeSearchText?: (text: string) => unknown;
  onListDeleted: () => void;
  onListRenamed?: (nextSlug: string) => void;
  onOpenItem: (itemId: string) => void;
}) {
  const { entry, list } = props;
  const { space, statuses, modules } = entry;
  const todayKey = useTodayDateKey();
  const queryClient = useQueryClient();
  const change = useUndoableChange();

  const [viewId, setViewId] = useState<ListViewId>(() => {
    const stored = String(readStored(lastListViewKey(list.id)) ?? "list");
    return LIST_VIEWS.some((v) => v.id === stored) ? (stored as ListViewId) : "list";
  });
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

  const listsQuery = useQuery({
    queryKey: [...queryKeys.spaceLists(space.id), "with-archived"],
    queryFn: () => api.listSpaceLists(space.id, { includeArchived: true }),
  });
  const liveProgress = listsQuery.data?.lists.find((entryItem) => entryItem.list.id === list.id);
  const doneItems = liveProgress?.doneItems ?? list.doneItems;
  const totalItems = liveProgress?.totalItems ?? list.totalItems;
  const openItems = liveProgress?.openItems ?? list.openItems;
  const inProgressItems = liveProgress?.inProgressItems ?? list.inProgressItems;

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
    storageKeyOverride: `b4work-list-filters:${list.id}`,
    initialFilterText: props.initialSearchText,
    onFilterTextChange: props.onChangeSearchText,
  });

  const scopedFilters = useMemo(
    () => ({ ...filtering.filters, listIds: [list.id] }),
    [filtering.filters, list.id],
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
      queryKeyOverride: queryKeys.listItems(space.id, list.id),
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

  function invalidateListCaches(): void {
    void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.spaceListsPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.spaceOverviewPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.todayPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.itemsPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.trashPrefix });
  }

  function toggleArchive(): void {
    const nextArchivedAt = list.archivedAt ? null : new Date().toISOString();
    change.mutate({
      topic: `list:${list.id}:archivedAt`,
      run: async (options) => {
        await api.updateList(list.id, { archivedAt: nextArchivedAt }, options);
        invalidateListCaches();
        return nextArchivedAt ? `Archived list “${list.name}”` : `Unarchived list “${list.name}”`;
      },
    });
  }

  function deleteList(): void {
    setConfirmingDelete(false);
    change.mutate({
      topic: `list:${list.id}:delete`,
      run: async (options) => {
        await api.deleteList(list.id, options);
        invalidateListCaches();
        props.onListDeleted();
        return `Deleted list “${list.name}”`;
      },
    });
  }

  const activeListCount = (entry.lists ?? []).filter((l) => l.archivedAt === null).length;
  const canArchiveOrDelete = list.archivedAt !== null || activeListCount > 1;
  const activeView = LIST_VIEWS.find((v) => v.id === viewId) ?? LIST_VIEWS[0];
  const progressText = describeListProgress(doneItems, totalItems);
  const archivedDay = list.archivedAt
    ? formatHumanDateKey(getLocalDateKey(new Date(list.archivedAt)))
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
          <span className="b4-bidi truncate font-medium text-ink-primary">{list.name}</span>
        </nav>

        {Boolean(list.archivedAt) && (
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
              <List aria-hidden="true" className="h-5 w-5 shrink-0" style={{ color: list.color }} />
              <span className="b4-bidi min-w-0 break-words">{list.name}</span>
            </h1>
            {list.description && (
              <p className="b4-bidi text-xs text-ink-secondary">{list.description}</p>
            )}
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-ink-muted tabular-nums">
              <span>{progressText ?? "No items yet"}</span>
              {openItems > 0 && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{countOf(openItems, "open item")}</span>
                </>
              )}
              {inProgressItems > 0 && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{inProgressItems} in progress</span>
                </>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setEditingDialog(true)}
              className={SECONDARY_BUTTON}
            >
              <Pencil className="h-3.5 w-3.5" />
              Edit
            </button>
            {canArchiveOrDelete && (
              <Menu
                label={`Options for list "${list.name}"`}
                groups={[
                  {
                    entries: [
                      {
                        label: list.archivedAt ? "Unarchive" : "Archive",
                        icon: list.archivedAt ? ArchiveRestore : Archive,
                        onSelect: toggleArchive,
                      },
                    ],
                  },
                  {
                    entries: [
                      {
                        label: "Delete list",
                        icon: Trash2,
                        danger: true,
                        onSelect: () => setConfirmingDelete(true),
                      },
                    ],
                  },
                ]}
              />
            )}
          </div>
        </div>

        <fieldset
          aria-label="List views"
          className="flex min-w-0 overflow-x-auto border-b border-border-subtle text-xs"
        >
          {LIST_VIEWS.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              aria-pressed={id === viewId}
              onClick={() => {
                if (id === viewId) return;
                writeStored(lastListViewKey(list.id), id);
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
        list={{ id: list.id, name: list.name }}
        labels={labels}
        templates={itemTemplates}
        agentsEnabled={agentsEnabled}
        filtering={filtering}
      />

      <SpaceFilterBar
        filtering={filtering}
        statuses={statuses}
        labels={labels}
        lists={entry.lists}
        hideListFilter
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
          Could not load the items of this list.{" "}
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
          list={{ id: list.id, name: list.name }}
          onClose={() => setArchiveStatus(null)}
        />
      )}

      {editingDialog && (
        <SpaceListDialog
          spaceId={space.id}
          spaceName={space.name}
          list={{
            id: list.id,
            name: list.name,
            description: list.description,
            color: list.color,
            version: list.version,
          }}
          onSaved={(updated) => {
            if (updated.slug !== list.slug) {
              props.onListRenamed?.(updated.slug);
            }
          }}
          onClose={() => setEditingDialog(false)}
        />
      )}

      {confirmingDelete && (
        <Dialog
          title={`Delete list “${list.name}”?`}
          onClose={() => setConfirmingDelete(false)}
          actions={
            <button
              type="button"
              onClick={deleteList}
              className={`${SECONDARY_BUTTON} text-danger`}
            >
              Delete list
            </button>
          }
        >
          <p>
            Moves “<Bidi>{list.name}</Bidi>”
            {totalItems > 0 ? ` and its ${countOf(totalItems, "item")}` : ""} to the trash. You can
            undo right away or restore {totalItems > 0 ? "them" : "it"} from Trash later.
          </p>
        </Dialog>
      )}
    </div>
  );
}

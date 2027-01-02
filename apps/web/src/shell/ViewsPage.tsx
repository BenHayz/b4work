import type { BootstrapPayload, Item, SmartView, SortDir } from "@b4work/contracts";
import {
  BUILTIN_SMART_VIEWS,
  EMPTY_SMART_VIEW_FILTER,
  normalizeSmartViewFilter,
} from "@b4work/contracts/smartViews";
import { formatWaitingDuration } from "@b4work/contracts/waiting";
import { countOf } from "@b4work/contracts/words";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArchiveRestore, ArrowDown, ArrowUp, Pencil, Plus, Trash2 } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { api } from "../lib/api.ts";
import { createClientBatchId } from "../lib/batchId.ts";
import {
  formatDoneDate,
  formatDoneTooltip,
  formatHumanDateKey,
  formatSinceDate,
  getLocalDateKey,
  useTodayDateKey,
} from "../lib/date.ts";
import {
  byDueDate,
  byPerson,
  byPriority,
  bySpace,
  byWaitingOn,
  type ItemSection,
  splitIntoSections,
} from "../lib/itemSections.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { type ItemSort, sortItems } from "../lib/sortItems.ts";
import { itemActionKeys, useItemActions } from "../lib/useItemActions.ts";
import { useItemPages } from "../lib/useItemPages.ts";
import { useItemSelection } from "../lib/useItemSelection.ts";
import { useListKeyboardNav } from "../lib/useListKeyboardNav.ts";
import { useListRowFocus } from "../lib/useListRowFocus.ts";
import { placesInLongList } from "../lib/useNearScreen.ts";
import { useStoredState } from "../lib/useStoredState.ts";
import { useOfferUndo } from "../lib/useUndoableChange.ts";
import { Bidi } from "../ui/BidiText.tsx";
import { PRIMARY_BUTTON, SECONDARY_BUTTON, TOOL_BUTTON } from "../ui/buttonStyles.ts";
import { ItemBadges } from "../ui/ItemBadges.tsx";
import { ItemMenu } from "../ui/ItemMenu.tsx";
import { ItemRow } from "../ui/ItemRow.tsx";
import { Pill } from "../ui/Pill.tsx";
import { PinButton } from "../ui/PinButton.tsx";
import { SearchField } from "../ui/SearchField.tsx";
import { SelectToggle } from "../ui/SelectToggle.tsx";
import { SmartViewEditor } from "./SmartViewEditor.tsx";
import { UniversalBulkBar } from "./UniversalBulkBar.tsx";

const FIRST_VIEW_ID = "builtin:high_priority";

const GROUPINGS = {
  none: "None",
  space: "Space",
  priority: "Priority",
  waitingOn: "Waiting on",
  due: "Due date",
} as const;
const WAITING_OTHER_GROUPINGS = {
  none: "None",
  person: "Person",
  space: "Space",
  priority: "Priority",
  waitingOn: "Waiting on",
  due: "Due date",
} as const;
type Grouping = keyof typeof WAITING_OTHER_GROUPINGS;

const SORT_KEYS = {
  priority: "Priority",
  dueAt: "Due date",
  scheduledFor: "Scheduled",
  title: "Title",
  updatedAt: "Last change",
} as const satisfies Partial<Record<ItemSort["key"], string>>;
type SortKey = keyof typeof SORT_KEYS;

type ViewSort = (ItemSort & { key: SortKey }) | null;

interface BuiltinViewPrefs {
  groupBy?: Grouping;
  sort?: ViewSort;
}

function readGrouping(stored: unknown): Grouping {
  // Older versions called it "court"
  const grouping = stored === "court" ? "waitingOn" : String(stored);
  return grouping in WAITING_OTHER_GROUPINGS ? (grouping as Grouping) : "none";
}

function readSort(stored: unknown): ViewSort {
  const { key, ascending } = (stored ?? {}) as Partial<ItemSort>;
  return key && key in SORT_KEYS ? { key: key as SortKey, ascending: ascending !== false } : null;
}

function readPrefsMap(stored: unknown): Record<string, BuiltinViewPrefs> {
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return {};
  const result: Record<string, BuiltinViewPrefs> = {};
  for (const [id, raw] of Object.entries(stored as Record<string, unknown>)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const entry = raw as Record<string, unknown>;
    result[id] = {
      groupBy: readGrouping(entry.groupBy),
      sort: readSort(entry.sort),
    };
  }
  return result;
}

function formatWaitingDetails(item: Item, todayKey: string): ReactNode | null {
  const note = item.waitingNote?.trim() || null;
  const sinceIso =
    typeof item.meta.waitingSince === "string" ? item.meta.waitingSince : item.updatedAt;
  const duration = formatWaitingDuration(sinceIso, todayKey);
  if (note && duration) {
    return (
      <>
        <Bidi className="b4-bidi">{note}</Bidi> · {duration}
      </>
    );
  }
  if (note) return <Bidi className="b4-bidi">{note}</Bidi>;
  if (duration) return `Waiting ${duration}`;
  return null;
}

export function ViewsPage(props: {
  bootstrap: BootstrapPayload;
  initialViewId?: string;
  initialSearchText?: string;
  onSelectViewId?: (viewId: string, options?: { replace: boolean }) => void;
  onChangeSearchText?: (text: string) => unknown;
  onOpenItem: (itemId: string) => void;
}) {
  const { bootstrap } = props;
  const queryClient = useQueryClient();
  const offerUndo = useOfferUndo();
  const todayKey = useTodayDateKey();
  const actions = useItemActions();

  const globalAgentsMode =
    bootstrap.modules.find((m) => m.manifest.id === "agents")?.globalMode ?? "disabled";
  const agentsEnabled = globalAgentsMode !== "disabled";
  const todayEnabled = bootstrap.modules.some(
    (m) => m.manifest.id === "today" && m.effectiveEnabled,
  );
  const canFocus = todayEnabled && !bootstrap.activeFocusSession;

  const builtinViews = useMemo(
    () => BUILTIN_SMART_VIEWS.filter((view) => !view.requiresAgents || agentsEnabled),
    [agentsEnabled],
  );
  const savedViewsQuery = useQuery({
    queryKey: queryKeys.smartViews(),
    queryFn: () => api.listSmartViews(),
    initialData: { smartViews: bootstrap.smartViews ?? [] },
  });
  const savedViews = savedViewsQuery.data.smartViews;

  const isKnownView = useCallback(
    (id: string | undefined): id is string =>
      builtinViews.some((view) => view.id === id) || savedViews.some((view) => view.id === id),
    [builtinViews, savedViews],
  );
  const [chosenId, setChosenId] = useState(props.initialViewId ?? FIRST_VIEW_ID);
  const [prevInitialViewId, setPrevInitialViewId] = useState(props.initialViewId);
  if (props.initialViewId !== prevInitialViewId) {
    setPrevInitialViewId(props.initialViewId);
    if (!props.initialViewId) {
      setChosenId(FIRST_VIEW_ID);
    } else if (isKnownView(props.initialViewId)) {
      setChosenId(props.initialViewId);
    }
  }
  const viewId = isKnownView(chosenId) ? chosenId : FIRST_VIEW_ID;

  // Handle saved views arriving after initial render or unknown view IDs in the URL
  useEffect(() => {
    if (!props.initialViewId) return;
    if (isKnownView(props.initialViewId)) {
      setChosenId(props.initialViewId);
    } else if (!savedViewsQuery.isFetching) {
      setChosenId(FIRST_VIEW_ID);
      props.onSelectViewId?.(FIRST_VIEW_ID, { replace: true });
    }
  }, [props.initialViewId, isKnownView, savedViewsQuery.isFetching, props.onSelectViewId]);

  function showView(id: string): void {
    if (props.onSelectViewId) {
      props.onSelectViewId(id);
    } else {
      setChosenId(id);
    }
  }

  const savedView = savedViews.find((view) => view.id === viewId);
  const builtinView = builtinViews.find((view) => view.id === viewId);
  const title = savedView?.name ?? builtinView?.name ?? "";
  const filter = useMemo(
    () =>
      savedView
        ? normalizeSmartViewFilter(savedView.filter)
        : (builtinView?.filter ?? EMPTY_SMART_VIEW_FILTER),
    [savedView, builtinView],
  );
  const isArchive = Boolean(builtinView?.archivedOnly);
  const isWaitingOtherView =
    !isArchive && filter.waitingOn.length === 1 && filter.waitingOn[0] === "other";
  const isSpaceDeleted = Boolean(savedView?.missingSpace);

  // While the editor is open, its view is null for a new one
  const [editor, setEditor] = useState<{ view: SmartView | null } | null>(null);
  const newViewButtonRef = useRef<HTMLButtonElement | null>(null);
  const editViewButtonRef = useRef<HTMLButtonElement | null>(null);
  const editorReturnFocusRef = useRef<HTMLElement | null>(null);

  function closeEditor(): void {
    flushSync(() => setEditor(null));
    const target = editorReturnFocusRef.current;
    editorReturnFocusRef.current = null;
    if (target?.isConnected && !target.hasAttribute("disabled")) target.focus();
    else newViewButtonRef.current?.focus();
  }

  const removal = useMutation({
    mutationFn: ({ view, batchId }: { view: SmartView; batchId: string }) =>
      api.deleteSmartView(view.id, { batchId }),
    onSuccess: (_, { view, batchId }) => {
      setEditor((cur) => (cur?.view?.id === view.id ? null : cur));
      showView(FIRST_VIEW_ID);
      void queryClient.invalidateQueries({ queryKey: queryKeys.smartViews() });
      void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix });
      offerUndo(`Deleted view "${view.name}"`, batchId);
    },
  });

  // Each built-in view keeps its own order and grouping locally; each saved view stores them on the view.
  const [builtinPrefs, setBuiltinPrefs] = useStoredState("b4work-views-prefs", readPrefsMap);
  const pendingOrderSavesRef = useRef(0);
  const orderTokenRef = useRef(0);
  const latestOrderTokenByViewRef = useRef(new Map<string, number>());
  const orderBaselineByViewRef = useRef(
    new Map<string, Pick<SmartView, "groupBy" | "sortBy" | "sortDir">>(),
  );
  const hadOrderSaveErrorRef = useRef(false);
  const saveOrderMutation = useMutation({
    scope: { id: "views-order" },
    mutationFn: ({
      id,
      patch,
    }: {
      id: string;
      patch: { groupBy?: Grouping; sortBy?: SortKey | null; sortDir?: "asc" | "desc" };
    }) => api.updateSmartView(id, patch),
    onMutate: async ({ id, patch }) => {
      pendingOrderSavesRef.current += 1;
      const token = ++orderTokenRef.current;
      latestOrderTokenByViewRef.current.set(id, token);
      await queryClient.cancelQueries({ queryKey: queryKeys.smartViews() });
      const current = queryClient.getQueryData<{ smartViews: SmartView[] }>(queryKeys.smartViews());
      if (!orderBaselineByViewRef.current.has(id)) {
        const existing = current?.smartViews.find((entry) => entry.id === id);
        if (existing) {
          orderBaselineByViewRef.current.set(id, {
            groupBy: existing.groupBy,
            sortBy: existing.sortBy,
            sortDir: existing.sortDir,
          });
        }
      }
      queryClient.setQueryData(
        queryKeys.smartViews(),
        (prev: { smartViews: SmartView[] } | undefined) => {
          if (!prev) return prev;
          return {
            smartViews: prev.smartViews.map((entry) =>
              entry.id === id ? { ...entry, ...patch } : entry,
            ),
          };
        },
      );
      return { id, token };
    },
    onError: (_err, _vars, context) => {
      hadOrderSaveErrorRef.current = true;
      if (context && latestOrderTokenByViewRef.current.get(context.id) === context.token) {
        const baseline = orderBaselineByViewRef.current.get(context.id);
        if (baseline) {
          queryClient.setQueryData(
            queryKeys.smartViews(),
            (prev: { smartViews: SmartView[] } | undefined) =>
              prev
                ? {
                    smartViews: prev.smartViews.map((entry) =>
                      entry.id === context.id ? { ...entry, ...baseline } : entry,
                    ),
                  }
                : prev,
          );
        }
      }
    },
    onSuccess: ({ smartView }, _vars, context) => {
      orderBaselineByViewRef.current.set(smartView.id, {
        groupBy: smartView.groupBy,
        sortBy: smartView.sortBy,
        sortDir: smartView.sortDir,
      });
      if (context && latestOrderTokenByViewRef.current.get(smartView.id) === context.token) {
        queryClient.setQueryData(
          queryKeys.smartViews(),
          (prev: { smartViews: SmartView[] } | undefined) =>
            prev
              ? {
                  smartViews: prev.smartViews.map((entry) =>
                    entry.id === smartView.id ? smartView : entry,
                  ),
                }
              : prev,
        );
      }
    },
    onSettled: (_data, _err, vars) => {
      pendingOrderSavesRef.current = Math.max(0, pendingOrderSavesRef.current - 1);
      if (pendingOrderSavesRef.current === 0) {
        const shouldRefetchViews = hadOrderSaveErrorRef.current;
        hadOrderSaveErrorRef.current = false;
        orderBaselineByViewRef.current.clear();
        latestOrderTokenByViewRef.current.clear();
        void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix });
        if (vars.patch.sortBy === null || shouldRefetchViews) {
          void queryClient.invalidateQueries({ queryKey: queryKeys.smartViewItemsPrefix });
        }
        if (shouldRefetchViews) {
          void queryClient.invalidateQueries({ queryKey: queryKeys.smartViews() });
        }
      }
    },
  });

  const grouping: Grouping = savedView
    ? readGrouping(savedView.groupBy)
    : (builtinPrefs[viewId]?.groupBy ?? "none");
  const sort: ViewSort = savedView
    ? savedView.sortBy && savedView.sortBy in SORT_KEYS
      ? { key: savedView.sortBy as SortKey, ascending: savedView.sortDir !== "desc" }
      : null
    : (builtinPrefs[viewId]?.sort ?? null);

  function setGrouping(next: Grouping): void {
    if (savedView) {
      saveOrderMutation.mutate({ id: savedView.id, patch: { groupBy: next } });
      return;
    }
    setBuiltinPrefs({
      ...builtinPrefs,
      [viewId]: { ...builtinPrefs[viewId], groupBy: next },
    });
  }

  function setSort(next: ViewSort): void {
    if (savedView) {
      saveOrderMutation.mutate({
        id: savedView.id,
        patch: {
          sortBy: next ? next.key : null,
          sortDir: next ? (next.ascending ? "asc" : "desc") : "asc",
        },
      });
      return;
    }
    setBuiltinPrefs({
      ...builtinPrefs,
      [viewId]: { ...builtinPrefs[viewId], sort: next },
    });
  }

  const [searchText, setSearchTextState] = useState(props.initialSearchText ?? "");
  const onChangeSearchTextRef = useRef(props.onChangeSearchText);
  onChangeSearchTextRef.current = props.onChangeSearchText;
  const pendingSearchSyncRef = useRef(0);
  const lastEmittedSearchRef = useRef<string | undefined>(props.initialSearchText);
  const [prevUrlSearch, setPrevUrlSearch] = useState(props.initialSearchText);
  const [prevViewIdForSearch, setPrevViewIdForSearch] = useState(viewId);

  if (viewId !== prevViewIdForSearch) {
    setPrevViewIdForSearch(viewId);
    setPrevUrlSearch(props.initialSearchText);
    lastEmittedSearchRef.current = props.initialSearchText;
    const nextText = props.initialSearchText ?? "";
    if (searchText !== nextText) setSearchTextState(nextText);
  } else if (props.initialSearchText !== prevUrlSearch) {
    setPrevUrlSearch(props.initialSearchText);
    if (
      pendingSearchSyncRef.current === 0 &&
      props.initialSearchText !== lastEmittedSearchRef.current
    ) {
      lastEmittedSearchRef.current = props.initialSearchText;
      const nextText = props.initialSearchText ?? "";
      if (searchText !== nextText) setSearchTextState(nextText);
    }
  }

  function setSearchText(nextText: string): void {
    setSearchTextState(nextText);
    const onChange = onChangeSearchTextRef.current;
    if (!onChange) return;
    const normalized = nextText.length > 0 ? nextText : undefined;
    if (normalized === lastEmittedSearchRef.current) return;
    lastEmittedSearchRef.current = normalized;
    pendingSearchSyncRef.current += 1;
    void Promise.resolve(onChange(nextText)).finally(() => {
      pendingSearchSyncRef.current = Math.max(0, pendingSearchSyncRef.current - 1);
    });
  }

  const sortParams = useMemo(
    () =>
      sort
        ? { sortBy: sort.key, sortDir: (sort.ascending ? "asc" : "desc") as SortDir }
        : undefined,
    [sort],
  );
  const smartViewParams = useMemo(
    () => ({
      date: todayKey,
      ...(sortParams ?? {}),
    }),
    [todayKey, sortParams],
  );

  const found = useItemPages({
    queryKey: queryKeys.smartViewItems(viewId, todayKey, sortParams),
    params: smartViewParams,
    fetchPage: ({ limit, offset }) =>
      api.runSmartView(viewId, { ...smartViewParams, limit, offset }),
    enabled: !isSpaceDeleted,
  });
  const spaceById = useMemo(
    () => new Map(bootstrap.spaces.map((entry) => [entry.space.id, entry])),
    [bootstrap.spaces],
  );
  const labelById = useMemo(
    () => new Map(bootstrap.labels.map((label) => [label.id, label])),
    [bootstrap.labels],
  );

  const closedStatuses = useMemo(() => {
    const statuses = bootstrap.spaces.flatMap((space) => space.statuses);
    return {
      doneStatusIds: new Set(statuses.filter((st) => st.group === "done").map((st) => st.id)),
      canceledStatusIds: new Set(
        statuses.filter((st) => st.group === "canceled").map((st) => st.id),
      ),
    };
  }, [bootstrap.spaces]);
  const { canceledStatusIds } = closedStatuses;

  const text = searchText.trim().toLowerCase();
  const matching = useMemo(
    () =>
      found.items.filter((item) =>
        [
          item.title,
          item.description,
          item.waitingNote,
          spaceById.get(item.spaceId ?? "")?.space.name,
          ...item.labelIds.map((id) => labelById.get(id)?.name),
        ].some((part) => part?.toLowerCase().includes(text)),
      ),
    [found.items, text, spaceById, labelById],
  );
  const effectiveGrouping: Grouping =
    grouping === "person" && !isWaitingOtherView ? "none" : grouping;
  const sections = useMemo(() => {
    const rules = {
      none: () => [{ key: "all", label: "", color: "", matches: () => true }],
      person: () => byPerson(matching),
      space: () => bySpace(bootstrap.spaces),
      priority: () => byPriority(closedStatuses),
      waitingOn: () => byWaitingOn(closedStatuses),
      due: () => byDueDate(todayKey, closedStatuses),
    };
    const sorted = sort ? sortItems(matching, sort) : matching;
    return splitIntoSections(sorted, rules[effectiveGrouping]()).filter(
      ({ items }) => items.length > 0,
    );
  }, [matching, sort, effectiveGrouping, bootstrap.spaces, todayKey, closedStatuses]);
  const visibleItems = useMemo(() => sections.flatMap((section) => section.items), [sections]);
  const visibleItemIds = useMemo(() => visibleItems.map((item) => item.id), [visibleItems]);
  const places = useMemo(() => placesInLongList(visibleItems), [visibleItems]);
  const rowFocus = useListRowFocus({
    itemIds: visibleItemIds,
    emptyFallbackRef: newViewButtonRef,
    resetKey: `${viewId}:${effectiveGrouping}`,
  });

  const selection = useItemSelection(visibleItems);
  const { clearSelection } = selection;
  // biome-ignore lint/correctness/useExhaustiveDependencies: another view starts over
  useEffect(() => {
    clearSelection();
  }, [viewId, clearSelection]);

  const { onToggleDone, onSetPriority, ...planningKeys } = itemActionKeys(actions);
  const { focusedId } = useListKeyboardNav({
    items: visibleItems,
    enabled: !editor,
    onOpen: (item) => props.onOpenItem(item.id),
    onToggleSelect: (item, shiftKey) => selection.toggleItem(item.id, shiftKey),
    onToggleDone,
    onSetPriority,
    ...(isArchive ? {} : planningKeys),
    ...(todayEnabled ? {} : { onScheduleToday: undefined, onScheduleTomorrow: undefined }),
    ...(canFocus ? {} : { onStartFocus: undefined }),
  });

  const showsLastChange =
    !isArchive && (filter.untouchedDays !== undefined || filter.updatedWindow === "not_30d");

  return (
    <div
      className={`mx-auto max-w-4xl space-y-5 ${selection.selectedCount > 0 ? "pb-32 sm:pb-20" : ""}`}
    >
      <header className="flex items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-ink-primary">Views</h1>
          <p className="mt-1 text-sm text-ink-secondary">
            Items from all your Spaces that have something in common.
          </p>
        </div>
        <button
          ref={newViewButtonRef}
          type="button"
          onClick={() => {
            editorReturnFocusRef.current = newViewButtonRef.current;
            setEditor({ view: null });
          }}
          className={PRIMARY_BUTTON}
        >
          <Plus className="h-3.5 w-3.5" />
          New view
        </button>
      </header>

      <fieldset aria-label="Views" className="flex flex-wrap items-center gap-1.5">
        {[...builtinViews, ...savedViews].map((view) => (
          <Pill key={view.id} pressed={view.id === viewId} onClick={() => showView(view.id)}>
            <span className="b4-bidi truncate">{view.name}</span>
          </Pill>
        ))}
      </fieldset>

      {editor && (
        <SmartViewEditor
          key={editor.view?.id ?? "new"}
          view={editor.view}
          spaces={bootstrap.spaces}
          labels={bootstrap.labels}
          agentsEnabled={agentsEnabled}
          onSaved={(view) => {
            flushSync(() => {
              setEditor(null);
              showView(view.id);
            });
            editorReturnFocusRef.current = null;
            newViewButtonRef.current?.focus();
          }}
          onClose={closeEditor}
        />
      )}

      <section className="rounded-lg border border-border-subtle bg-surface-elevated">
        <header className="space-y-3 border-b border-border-subtle p-3">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <h2 className="b4-bidi text-sm font-semibold break-words text-ink-primary">
                {title}
              </h2>
              {builtinView && (
                <p className="text-xs text-ink-secondary">{builtinView.description}</p>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {!isSpaceDeleted && (
                <PinButton entityType="smart_view" id={viewId} pins={bootstrap.pins} />
              )}
              {savedView && (
                <>
                  <button
                    ref={editViewButtonRef}
                    type="button"
                    aria-label={`Edit view "${title}"`}
                    title="Edit this view"
                    onClick={() => {
                      editorReturnFocusRef.current = editViewButtonRef.current;
                      setEditor({ view: savedView });
                    }}
                    className={TOOL_BUTTON}
                  >
                    <Pencil className="h-4 w-4" />
                  </button>
                  <button
                    type="button"
                    aria-label={`Delete view "${title}"`}
                    title="Delete this view"
                    disabled={removal.isPending}
                    onClick={() =>
                      removal.mutate({ view: savedView, batchId: createClientBatchId() })
                    }
                    className={TOOL_BUTTON}
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </>
              )}
            </div>
          </div>
          {!isSpaceDeleted && (
            <div className="flex flex-wrap items-center gap-2">
              <SearchField
                label="Filter items in view"
                clearLabel="Clear view filter"
                value={searchText}
                onChange={setSearchText}
              />
              <Choice
                label="Group by"
                name="Group view items by"
                value={effectiveGrouping}
                options={isWaitingOtherView ? WAITING_OTHER_GROUPINGS : GROUPINGS}
                onChange={setGrouping}
              />
              <div className="flex items-center gap-1">
                <Choice
                  label="Sort by"
                  name="Sort view items by"
                  value={sort?.key ?? "none"}
                  options={{ none: "None", ...SORT_KEYS }}
                  onChange={(key) =>
                    // What changed last is usually what someone looks for
                    setSort(key === "none" ? null : { key, ascending: key !== "updatedAt" })
                  }
                />
                {sort && (
                  <button
                    type="button"
                    aria-label={`Sort direction: ${sort.ascending ? "ascending" : "descending"}`}
                    title="Reverse the order"
                    onClick={() => setSort({ ...sort, ascending: !sort.ascending })}
                    className="rounded p-1.5 text-ink-secondary focus-visible:outline-hidden hover:bg-surface-hover hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent"
                  >
                    {sort.ascending ? (
                      <ArrowUp className="h-3.5 w-3.5" />
                    ) : (
                      <ArrowDown className="h-3.5 w-3.5" />
                    )}
                  </button>
                )}
              </div>
              <div className="ml-auto flex items-center gap-2">
                <span aria-live="polite" className="shrink-0 text-xs text-ink-muted">
                  {text && `${matching.length} of `}
                  {countOf(found.total, "item")}
                </span>
                <SelectToggle selection={selection} />
              </div>
            </div>
          )}
        </header>

        {isSpaceDeleted ? (
          <Notice>
            The Space of this view was deleted. Edit the view to pick another Space, or delete it.
          </Notice>
        ) : !found.isLoaded ? (
          <Notice>
            {found.retry ? (
              <>
                Could not load these items.{" "}
                <TextButton onClick={() => void found.retry?.()}>Try again</TextButton>
              </>
            ) : (
              "Loading items..."
            )}
          </Notice>
        ) : found.items.length === 0 ? (
          <Notice>
            No items match “<Bidi>{title}</Bidi>” right now.
          </Notice>
        ) : visibleItems.length === 0 ? (
          <Notice>
            {found.remaining > 0 ? "None of the loaded items match" : "No items match"} “
            <Bidi>{searchText.trim()}</Bidi>”.{" "}
            <TextButton onClick={() => setSearchText("")}>Clear</TextButton>
          </Notice>
        ) : (
          <div ref={rowFocus.containerRef} onFocusCapture={rowFocus.onFocusCapture}>
            {sections.map((section) => (
              <div key={section.key}>
                {effectiveGrouping !== "none" && <SectionHeading section={section} />}
                <div className="divide-y divide-border-subtle">
                  {section.items.map((item) => {
                    const isCanceled = canceledStatusIds.has(item.statusId ?? "");
                    const entry = spaceById.get(item.spaceId ?? "");
                    const waitingDetails = isWaitingOtherView
                      ? formatWaitingDetails(item, todayKey)
                      : null;
                    const doneLabel = item.completedAt
                      ? formatDoneDate(item.completedAt, todayKey)
                      : null;
                    const doneTooltip = item.completedAt
                      ? formatDoneTooltip(item.completedAt)
                      : undefined;
                    return (
                      <ItemRow
                        key={item.id}
                        item={item}
                        rowIndex={places.get(item.id)}
                        canceled={isCanceled}
                        focused={focusedId === item.id}
                        selection={selection}
                        onToggleDone={() => actions.toggleDone(item)}
                        onOpen={() => props.onOpenItem(item.id)}
                        badges={
                          <>
                            <ItemBadges
                              item={item}
                              closed={Boolean(item.completedAt) || isCanceled}
                              todayKey={todayKey}
                              space={effectiveGrouping === "space" ? undefined : entry?.space}
                              labelById={labelById}
                              hideWaitingNote={isWaitingOtherView}
                              onOpenParent={props.onOpenItem}
                              blockerCount={found.activeBlockerCounts[item.id]}
                              blockingCount={found.activeBlockingCounts[item.id]}
                              subtaskCount={found.subtaskCounts[item.id]}
                            />
                            {doneLabel && (
                              <span title={doneTooltip} className="text-2xs text-ink-muted">
                                {doneLabel}
                              </span>
                            )}
                            {isArchive && item.archivedAt && (
                              <span className="text-2xs text-ink-muted">
                                Archived{" "}
                                {formatHumanDateKey(getLocalDateKey(new Date(item.archivedAt)))}
                              </span>
                            )}
                            {showsLastChange && (
                              <span className="text-2xs text-ink-muted">
                                Last change{" "}
                                {formatSinceDate(
                                  getLocalDateKey(new Date(item.updatedAt)),
                                  todayKey,
                                )}
                              </span>
                            )}
                          </>
                        }
                        details={
                          waitingDetails ? (
                            <p className="break-words text-ink-secondary">{waitingDetails}</p>
                          ) : undefined
                        }
                        menu={
                          <ItemMenu
                            item={item}
                            actions={actions}
                            canSchedule={todayEnabled}
                            canFocus={canFocus}
                            statuses={entry?.statuses}
                          />
                        }
                      >
                        {isArchive && (
                          <button
                            type="button"
                            onClick={() => actions.restore(item)}
                            className={SECONDARY_BUTTON}
                          >
                            <ArchiveRestore className="h-3.5 w-3.5" />
                            Restore
                          </button>
                        )}
                      </ItemRow>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}

        {found.isLoaded && (found.remaining > 0 || found.retry) && (
          <div className="flex justify-center border-t border-border-subtle p-3">
            {found.retry ? (
              <button
                type="button"
                onClick={() => void found.retry?.()}
                className={SECONDARY_BUTTON}
              >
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
      </section>

      <UniversalBulkBar
        selectedItems={selection.selectedItems}
        selectableCount={selection.selectableCount}
        spaces={bootstrap.spaces}
        labels={bootstrap.labels}
        agentsEnabled={agentsEnabled}
        globalAgentsMode={globalAgentsMode}
        todayEnabled={todayEnabled}
        isArchivedContext={isArchive}
        onSelectAll={selection.toggleAllVisible}
        onClear={selection.clearSelection}
      />
    </div>
  );
}

function Choice<Value extends string>(props: {
  label: string;
  /** What it is for, in full. */
  name: string;
  value: Value;
  options: Partial<Record<Value, string>>;
  onChange: (value: Value) => void;
}) {
  return (
    <label className="flex items-center gap-1.5 text-xs text-ink-secondary">
      {props.label}
      <select
        aria-label={props.name}
        value={props.value}
        onChange={(e) => props.onChange(e.target.value as Value)}
        className="rounded-md border border-border-subtle bg-surface-card px-2 py-1.5 text-xs text-ink-primary"
      >
        {(Object.entries(props.options) as Array<[Value, string]>).map(([value, label]) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </select>
    </label>
  );
}

function SectionHeading(props: { section: ItemSection }) {
  const { label, color, items } = props.section;
  return (
    <h3 className="flex items-center gap-2 border-b border-border-subtle bg-surface-card/40 px-3 py-1.5 text-xs font-semibold text-ink-primary">
      <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: color }} />
      <span className="b4-bidi truncate">{label}</span>
      <span className="font-normal text-ink-muted">{items.length}</span>
    </h3>
  );
}

function Notice(props: { children: ReactNode }) {
  return <p className="p-6 text-sm text-ink-secondary">{props.children}</p>;
}

function TextButton(props: { onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" onClick={props.onClick} className="text-link underline">
      {props.children}
    </button>
  );
}

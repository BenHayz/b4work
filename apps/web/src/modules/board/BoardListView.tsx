import type { ItemGroupCounts, ItemPriority, Status, WaitingOnFilter } from "@b4work/contracts";
import { Archive, ChevronRight, Plus } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ListItemsParams } from "../../lib/api.ts";
import { useTodayDateKey } from "../../lib/date.ts";
import type { ItemSection } from "../../lib/itemSections.ts";
import { useListRowFocus } from "../../lib/useListRowFocus.ts";
import { useStoredState } from "../../lib/useStoredState.ts";
import { QUIET_BUTTON, SECONDARY_BUTTON } from "../../ui/buttonStyles.ts";
import { Menu } from "../../ui/Menu.tsx";
import { SelectToggle } from "../../ui/SelectToggle.tsx";
import type { SpaceViewProps } from "../types.ts";
import { BulkSelectionBar } from "./BulkSelectionBar.tsx";
import { groupItems, LIST_GROUPINGS, type ListGrouping } from "./listGroups.ts";
import { OlderDoneLine } from "./OlderDoneLine.tsx";
import { OutlineView } from "./OutlineView.tsx";
import { SpaceItemRow } from "./SpaceItemRow.tsx";
import { useAddItem } from "./useAddItem.ts";
import { type SpaceList, useSpaceList } from "./useSpaceList.ts";
import { ViewOptions } from "./ViewOptions.tsx";

function readGrouping(stored: unknown): ListGrouping {
  // Older versions called it "court"
  const grouping = stored === "court" ? "waitingOn" : String(stored);
  return grouping in LIST_GROUPINGS ? (grouping as ListGrouping) : "status";
}

function readCollapsed(stored: unknown): Record<string, boolean> {
  return stored && typeof stored === "object" && !Array.isArray(stored)
    ? (stored as Record<string, boolean>)
    : {};
}

function sectionTotal(
  section: ItemSection,
  grouping: ListGrouping,
  groupCounts?: ItemGroupCounts,
): number {
  const loaded = section.items.length;
  if (!groupCounts) return loaded;
  let serverCount: number | undefined;
  if (grouping === "status") {
    serverCount = groupCounts.status[section.key] ?? 0;
  } else if (grouping === "priority") {
    serverCount = groupCounts.priority[section.key.slice("priority:".length)] ?? 0;
  } else if (grouping === "waitingOn") {
    serverCount = groupCounts.waitingOn[section.key.slice("waiting:".length)] ?? 0;
  } else if (grouping === "schedule") {
    serverCount = groupCounts.schedule[section.key.slice("schedule:".length)] ?? 0;
  } else if (grouping === "cycle") {
    serverCount = groupCounts.cycle?.[section.key.slice("cycle:".length)] ?? 0;
  }
  return serverCount !== undefined ? Math.max(loaded, serverCount) : loaded;
}

function sectionFilter(
  section: ItemSection,
  grouping: ListGrouping,
): Partial<ListItemsParams> | undefined {
  if (grouping === "status") {
    return section.key === "no-status" ? undefined : { statusId: [section.key] };
  }
  if (grouping === "priority") {
    const key = section.key.slice("priority:".length);
    if (key === "done" || key === "canceled") return { statusGroup: [key] };
    return { priority: [key as ItemPriority], includeCompleted: false };
  }
  if (grouping === "waitingOn") {
    const key = section.key.slice("waiting:".length);
    if (key === "done" || key === "canceled") return { statusGroup: [key] };
    return { waitingOn: [key as WaitingOnFilter], includeCompleted: false };
  }
  if (grouping === "cycle") {
    const key = section.key.slice("cycle:".length);
    if (key === "done" || key === "canceled") return { statusGroup: [key] };
    return { cycleId: key === "none" ? null : key, includeCompleted: false };
  }
  return undefined;
}

export default function BoardListView(props: SpaceViewProps) {
  const { space, statuses } = props.space;
  const todayKey = useTodayDateKey();
  const [storedGrouping, setGrouping] = useStoredState(
    `b4work-list-groupby:${space.id}`,
    readGrouping,
  );
  const grouping: ListGrouping =
    storedGrouping === "cycle" && !props.cyclesEnabled ? "status" : storedGrouping;
  const [collapsed, setCollapsed] = useStoredState(
    `b4work-list-collapsed:${space.id}`,
    readCollapsed,
  );
  const isFiltering = props.filtering?.isFiltering ?? false;
  const isCollapsed = useCallback(
    (section: ItemSection) =>
      collapsed[section.key] ?? (Boolean(section.startsCollapsed) && !isFiltering),
    [collapsed, isFiltering],
  );

  const statusById = useMemo(() => new Map(statuses.map((st) => [st.id, st])), [statuses]);
  const hiddenCount = props.hiddenCompletedCount ?? 0;

  const allSections = useMemo(
    () => groupItems(props.items, grouping, statuses, todayKey, props.cycles ?? []),
    [props.items, grouping, statuses, todayKey, props.cycles],
  );
  const sections = useMemo(() => {
    const hiddenForSection = (section: ItemSection): number => {
      if (grouping === "status") return props.hiddenCompletedByStatus?.[section.key] ?? 0;
      if (
        section.key === "outline:done" ||
        section.key === "schedule:done" ||
        section.key === "priority:done" ||
        section.key === "waiting:done" ||
        section.key === "cycle:done"
      ) {
        return hiddenCount;
      }
      return 0;
    };
    return allSections
      .map((section) => ({
        section,
        total: sectionTotal(section, grouping, props.groupCounts),
        hidden: hiddenForSection(section),
      }))
      .filter(
        ({ section, total, hidden }) => total + hidden > 0 || (section.showsEmpty && !isFiltering),
      );
  }, [
    allSections,
    grouping,
    props.groupCounts,
    props.hiddenCompletedByStatus,
    hiddenCount,
    isFiltering,
  ]);
  const groupingOptions = useMemo(
    () =>
      Object.entries(LIST_GROUPINGS).filter(
        ([value]) => value !== "cycle" || Boolean(props.cyclesEnabled),
      ),
    [props.cyclesEnabled],
  );

  const groupingControl = (
    <label className="flex items-center gap-1.5 text-xs text-ink-secondary">
      Group by
      <select
        value={grouping}
        onChange={(e) => setGrouping(e.target.value as ListGrouping)}
        className="rounded-md border border-border-subtle bg-surface-card px-2 py-1.5 text-xs text-ink-primary"
      >
        {groupingOptions.map(([value, label]) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </select>
    </label>
  );

  if (grouping === "outline") {
    return (
      <OutlineView
        key={space.id}
        view={props}
        sections={sections}
        groupingControl={groupingControl}
      />
    );
  }

  return (
    <GroupedBoardList
      view={props}
      grouping={grouping}
      sections={sections}
      statusById={statusById}
      todayKey={todayKey}
      hiddenCount={hiddenCount}
      isFiltering={isFiltering}
      collapsed={collapsed}
      setCollapsed={setCollapsed}
      isCollapsed={isCollapsed}
      groupingControl={groupingControl}
    />
  );
}

function GroupedBoardList(props: {
  view: SpaceViewProps;
  grouping: Exclude<ListGrouping, "outline">;
  sections: ReadonlyArray<{ section: ItemSection; total: number; hidden: number }>;
  statusById: ReadonlyMap<string, Status>;
  todayKey: string;
  hiddenCount: number;
  isFiltering: boolean;
  collapsed: Record<string, boolean>;
  setCollapsed: (next: Record<string, boolean>) => void;
  isCollapsed: (section: ItemSection) => boolean;
  groupingControl: ReactNode;
}) {
  const {
    view,
    grouping,
    sections,
    statusById,
    todayKey,
    hiddenCount,
    isFiltering,
    collapsed,
    setCollapsed,
    isCollapsed,
    groupingControl,
  } = props;
  const visibleItems = useMemo(
    () => sections.flatMap(({ section }) => (isCollapsed(section) ? [] : section.items)),
    [sections, isCollapsed],
  );

  const list = useSpaceList(view, visibleItems);
  const { selection } = list;

  return (
    <div className={`space-y-3 ${selection.selectedCount > 0 ? "pb-20" : ""}`}>
      <ViewOptions slot={view.optionsSlot}>
        {groupingControl}
        <SelectToggle selection={selection} />
      </ViewOptions>

      {isFiltering && view.items.length === 0 && hiddenCount === 0 && (
        <div className="space-y-3 rounded-lg border border-border-subtle bg-surface-elevated p-6 text-center text-sm text-ink-secondary">
          <p>
            {view.filtering?.missingRefs.hasMissing
              ? "No items match because a filter in this view was deleted."
              : "No items match these filters."}
          </p>
          <button
            type="button"
            onClick={view.filtering?.showEverything}
            className={SECONDARY_BUTTON}
          >
            Clear filters
          </button>
        </div>
      )}

      {sections.map(({ section, total, hidden }) => {
        const groupKey = `${grouping}:${section.key}`;
        const filter = sectionFilter(section, grouping);
        const missing = Math.max(0, total - section.items.length);
        const isSectionCollapsed = isCollapsed(section);
        const sectionStatus = grouping === "status" ? statusById.get(section.key) : undefined;
        const doneStatus = sectionStatus?.group === "done" ? sectionStatus : undefined;
        return (
          <Section
            key={section.key}
            view={view}
            section={section}
            total={total}
            hidden={hidden}
            doneStatus={doneStatus}
            todayKey={todayKey}
            groupKey={groupKey}
            groupFilter={filter}
            collapsed={isSectionCollapsed}
            onExpand={() => {
              if (isSectionCollapsed) {
                setCollapsed({ ...collapsed, [section.key]: false });
              }
            }}
            onToggleCollapsed={() => {
              const nextCollapsed = !isSectionCollapsed;
              setCollapsed({ ...collapsed, [section.key]: nextCollapsed });
              if (!nextCollapsed && section.items.length === 0 && missing > 0 && filter) {
                view.onLoadGroupMore?.({ key: groupKey, filter });
              }
            }}
            showsStatus={grouping !== "status"}
            showsCycle={grouping !== "cycle"}
            list={list}
          />
        );
      })}

      <BulkSelectionBar view={view} selection={selection} />
    </div>
  );
}

function Section(props: {
  view: SpaceViewProps;
  section: ItemSection;
  total: number;
  hidden: number;
  doneStatus?: Status;
  todayKey: string;
  groupKey: string;
  groupFilter?: Partial<ListItemsParams>;
  collapsed: boolean;
  onExpand: () => void;
  onToggleCollapsed: () => void;
  /** Grouped by status, the section says it already. */
  showsStatus: boolean;
  /** Grouped by cycle, the section says it already. */
  showsCycle: boolean;
  list: SpaceList;
}) {
  const { view, section, total, hidden, doneStatus, todayKey, groupKey, groupFilter, collapsed } =
    props;
  const [isAdding, setIsAdding] = useState(false);
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const itemIds = useMemo(() => section.items.map((item) => item.id), [section.items]);
  const rowFocus = useListRowFocus({
    itemIds,
    emptyFallbackRef: toggleRef,
    resetKey: `${groupKey}:${collapsed}`,
  });
  const loaded = section.items.length;
  const missing = Math.max(0, total - loaded);
  const displayTotal = total + hidden;
  const isLoadingGroup = groupFilter
    ? (view.loadingGroupKeys?.has(groupKey) ?? false)
    : (view.isLoadingMore ?? false);

  useEffect(() => {
    if (
      view.showOlderCompleted &&
      !collapsed &&
      loaded === 0 &&
      missing > 0 &&
      groupFilter &&
      !isLoadingGroup &&
      !view.hasLoadError
    ) {
      view.onLoadGroupMore?.({ key: groupKey, filter: groupFilter });
    }
  }, [
    view.showOlderCompleted,
    collapsed,
    loaded,
    missing,
    groupFilter,
    isLoadingGroup,
    view.hasLoadError,
    view.onLoadGroupMore,
    groupKey,
  ]);

  return (
    <section
      aria-label={section.label}
      className="rounded-lg border border-border-subtle bg-surface-elevated"
    >
      <header className="flex items-center gap-1 pr-2">
        <h2 className="min-w-0 flex-1">
          <button
            ref={toggleRef}
            type="button"
            aria-expanded={!collapsed}
            onClick={props.onToggleCollapsed}
            className="flex w-full items-center gap-2 rounded-lg py-2 pl-3 text-left text-xs font-semibold text-ink-primary focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset"
          >
            <ChevronRight
              className={`h-4 w-4 shrink-0 text-ink-muted transition-transform ${
                collapsed ? "" : "rotate-90"
              }`}
            />
            <span
              className="h-2.5 w-2.5 shrink-0 rounded-full"
              style={{ backgroundColor: section.color }}
            />
            <span className="b4-bidi truncate">{section.label}</span>
            <span className="font-normal text-ink-muted tabular-nums">
              {loaded < total ? `${loaded} of ${displayTotal}` : displayTotal}
            </span>
          </button>
        </h2>
        {doneStatus && view.onArchiveDone && (
          <Menu
            label={`Actions for ${section.label}`}
            groups={[
              {
                entries: [
                  {
                    label: "Archive what is done…",
                    icon: Archive,
                    onSelect: () => view.onArchiveDone?.(doneStatus),
                  },
                ],
              },
            ]}
          />
        )}
        {section.newItem && (
          <button
            type="button"
            aria-label={`Add item to ${section.label}`}
            title={`Add item to ${section.label}`}
            aria-expanded={isAdding}
            onClick={() => setIsAdding((v) => !v)}
            className="rounded p-1.5 text-ink-secondary hover:bg-surface-hover hover:text-ink-primary focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        )}
      </header>

      {isAdding && (
        <InlineAdd
          view={view}
          section={section}
          onAdded={props.onExpand}
          onClose={() => setIsAdding(false)}
        />
      )}

      {!collapsed && (loaded > 0 || missing > 0 || hidden > 0) && (
        <div
          ref={rowFocus.containerRef}
          onFocusCapture={rowFocus.onFocusCapture}
          className="divide-y divide-border-subtle border-t border-border-subtle"
        >
          {section.items.map((item) => (
            <SpaceItemRow
              key={item.id}
              view={view}
              shared={props.list.shared}
              item={item}
              rowIndex={props.list.places.get(item.id)}
              isFocused={props.list.focusedId === item.id}
              isSelected={props.list.selection.isSelected(item.id)}
              isSelecting={props.list.selection.isSelecting}
              showsStatus={props.showsStatus}
              showsCycle={props.showsCycle}
            />
          ))}
          {missing > 0 && view.onLoadGroupMore && (
            <div className="px-3 py-1.5">
              <button
                type="button"
                disabled={isLoadingGroup}
                onClick={() => view.onLoadGroupMore?.({ key: groupKey, filter: groupFilter })}
                className={QUIET_BUTTON}
              >
                {isLoadingGroup ? "Loading..." : `Load ${missing} more`}
              </button>
            </div>
          )}
          {hidden > 0 && view.recentCompletedCutoff && (
            <OlderDoneLine
              count={hidden}
              cutoffDateKey={view.recentCompletedCutoff}
              todayKey={todayKey}
              onShow={view.onShowOlderCompleted}
              className="px-3 py-2"
            />
          )}
        </div>
      )}
    </section>
  );
}

function InlineAdd(props: {
  view: SpaceViewProps;
  section: ItemSection;
  onAdded: () => void;
  onClose: () => void;
}) {
  const { section } = props;
  const addItem = useAddItem(props.view.space, { filtering: props.view.filtering });
  const [title, setTitle] = useState("");
  const submittingRef = useRef(false);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        const typed = title.trim();
        if (!typed || submittingRef.current || addItem.isPending) return;
        submittingRef.current = true;
        setTitle("");
        props.onAdded();
        addItem.mutate(
          { title: typed, ...section.newItem },
          {
            onError: () => setTitle((now) => now || typed),
            onSettled: () => {
              submittingRef.current = false;
            },
          },
        );
      }}
      className="flex gap-2 border-t border-border-subtle px-3 py-2"
    >
      <input
        // biome-ignore lint/a11y/noAutofocus: opened by a click to type in it
        autoFocus
        dir="auto"
        aria-label={`New item in ${section.label}`}
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            props.onClose();
          }
        }}
        placeholder={`New item in ${section.label}...`}
        className="min-w-0 flex-1 rounded border border-border-subtle bg-surface-card px-2.5 py-1.5 text-sm text-ink-primary placeholder:text-ink-muted focus-visible:outline-hidden focus-visible:border-accent focus-visible:ring-2 focus-visible:ring-accent/40"
      />
      <button
        type="submit"
        disabled={!title.trim() || addItem.isPending}
        className={SECONDARY_BUTTON}
      >
        Add
      </button>
    </form>
  );
}

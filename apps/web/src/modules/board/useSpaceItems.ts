import type { CycleWithProgress, StatusGroup } from "@b4work/contracts";
import { NO_CYCLE_FILTER } from "@b4work/contracts/cycles";
import { shiftDateKey } from "@b4work/contracts/date";
import { useMemo, useRef } from "react";
import { localDateKeyFromTimestamp, useTodayDateKey } from "../../lib/date.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { useItemPages } from "../../lib/useItemPages.ts";
import { useSettled } from "../../lib/useSettled.ts";
import {
  includesSubtasks,
  matchesFilters,
  type SpaceFilters,
  type SpaceSort,
  showsClosed,
  toListParams,
} from "./spaceFilters.ts";

/** Default window of finished items shown in List, Board, and Table before clicking "Show". */
export const RECENT_COMPLETED_DAYS = 14;

export interface SpaceItemCounts {
  open: number;
  done: number;
  canceled: number;
}

/** The items of a Space that match its filters. */
export function useSpaceItems(
  spaceId: string,
  filters: SpaceFilters,
  enabled: boolean,
  closedStatusIds?: ReadonlySet<string>,
  sort?: SpaceSort,
  options?: {
    allowSubtasks?: boolean;
    statusGroupById?: ReadonlyMap<string, StatusGroup>;
    doneStatusIds?: ReadonlySet<string>;
    showOlderCompleted?: boolean;
    cycles?: readonly CycleWithProgress[];
    queryKeyOverride?: readonly unknown[];
  },
) {
  const allowSubtasks = options?.allowSubtasks ?? false;
  const statusGroupById = options?.statusGroupById;
  const doneStatusIds = options?.doneStatusIds;
  const showOlderCompleted = options?.showOlderCompleted ?? false;
  const cycles = options?.cycles;
  const queryKey = options?.queryKeyOverride ?? queryKeys.spaceItems(spaceId);
  const todayKey = useTodayDateKey();
  const typedText = filters.filterText.trim();
  const settledText = useSettled(typedText);
  const filterText = typedText && settledText;
  const queryIncludesSubtasks = allowSubtasks && includesSubtasks({ ...filters, filterText });
  const wantsSubtasks = allowSubtasks && includesSubtasks(filters);
  const wantsClosed = showsClosed(filters, closedStatusIds);
  const asksForDoneStatus = filters.statusIds.some((id) => doneStatusIds?.has(id));
  const asksForDoneGroup = filters.statusGroups.includes("done");
  const asksForFinishedWindow = filters.completedWindow !== "any";
  const asksForSpecificCycle = filters.cycleIds.some((id) => id !== NO_CYCLE_FILTER);
  const recentCompletedCutoff = shiftDateKey(todayKey, -RECENT_COMPLETED_DAYS);
  const usesRecentWindow =
    wantsClosed &&
    !showOlderCompleted &&
    typedText === "" &&
    !asksForDoneStatus &&
    !asksForDoneGroup &&
    !asksForFinishedWindow &&
    !asksForSpecificCycle;
  const queryRecentCompletedFrom =
    wantsClosed &&
    !showOlderCompleted &&
    filterText === "" &&
    !asksForDoneStatus &&
    !asksForDoneGroup &&
    !asksForFinishedWindow &&
    !asksForSpecificCycle
      ? recentCompletedCutoff
      : undefined;

  const activeCycleIds = useMemo(
    () =>
      cycles
        ? new Set(
            cycles.filter(({ cycle }) => cycle.status === "active").map(({ cycle }) => cycle.id),
          )
        : undefined,
    [cycles],
  );
  const validCycleIds = useMemo(
    () => (cycles ? new Set(cycles.map(({ cycle }) => cycle.id)) : undefined),
    [cycles],
  );
  const params = useMemo(
    () => ({
      ...toListParams({ ...filters, filterText }, todayKey, closedStatusIds),
      spaceId,
      topLevelOnly: !queryIncludesSubtasks,
      ...(queryRecentCompletedFrom ? { recentCompletedFrom: queryRecentCompletedFrom } : {}),
      ...(sort
        ? { sortBy: sort.key, sortDir: (sort.ascending ? "asc" : "desc") as "asc" | "desc" }
        : { openFirst: true, includeCounts: true, date: todayKey }),
    }),
    [
      filters,
      filterText,
      todayKey,
      spaceId,
      sort,
      queryIncludesSubtasks,
      closedStatusIds,
      queryRecentCompletedFrom,
    ],
  );
  const found = useItemPages({ queryKey, params, enabled });

  // While the answer for other filters is on its way, the last one stays on screen
  const lastFound = useRef(found);
  if (found.isLoaded) lastFound.current = found;
  const shown = lastFound.current;
  const { items, clientHiddenCount, clientHiddenByStatus } = useMemo(() => {
    const kept: typeof shown.items = [];
    let omitted = 0;
    const omittedByStatus: Record<string, number> = {};
    for (const item of shown.items) {
      if (
        !(wantsSubtasks || item.parentId === null) ||
        !matchesFilters(item, filters, {
          todayKey,
          statusGroupById,
          closedStatusIds,
          activeBlockerCounts: shown.activeBlockerCounts,
          activeCycleIds,
          validCycleIds,
        })
      ) {
        continue;
      }
      if (usesRecentWindow && item.completedAt) {
        const doneDay = localDateKeyFromTimestamp(item.completedAt);
        if (doneDay && doneDay < recentCompletedCutoff) {
          omitted += 1;
          const key = item.statusId ?? "no-status";
          omittedByStatus[key] = (omittedByStatus[key] ?? 0) + 1;
          continue;
        }
      }
      kept.push(item);
    }
    return { items: kept, clientHiddenCount: omitted, clientHiddenByStatus: omittedByStatus };
  }, [
    shown.items,
    shown.activeBlockerCounts,
    filters,
    todayKey,
    statusGroupById,
    closedStatusIds,
    wantsSubtasks,
    activeCycleIds,
    validCycleIds,
    usesRecentWindow,
    recentCompletedCutoff,
  ]);
  const isCurrent = found.isLoaded && filterText === typedText;
  const remaining = isCurrent ? found.remaining : 0;

  const hiddenCompletedCount = !usesRecentWindow
    ? 0
    : isCurrent && found.hiddenCompletedCount !== undefined
      ? found.hiddenCompletedCount
      : clientHiddenCount;
  const hiddenCompletedByStatus = !usesRecentWindow
    ? {}
    : isCurrent && found.hiddenCompletedByStatus !== undefined
      ? found.hiddenCompletedByStatus
      : clientHiddenByStatus;

  let loadedOpen = 0;
  let loadedDone = 0;
  let loadedCanceled = 0;
  for (const item of items) {
    const isDone = Boolean(item.completedAt) || Boolean(doneStatusIds?.has(item.statusId ?? ""));
    const isCanceled = !isDone && Boolean(closedStatusIds?.has(item.statusId ?? ""));
    if (isDone) loadedDone += 1;
    else if (isCanceled) loadedCanceled += 1;
    else loadedOpen += 1;
  }

  let groupOpenCount: number | undefined;
  let groupDoneCount: number | undefined;
  let groupCanceledCount: number | undefined;
  if (isCurrent && found.groupCounts) {
    let open = 0;
    let done = 0;
    let canceled = 0;
    for (const [statusId, cnt] of Object.entries(found.groupCounts.status)) {
      if (doneStatusIds?.has(statusId)) done += cnt;
      else if (closedStatusIds?.has(statusId)) canceled += cnt;
      else open += cnt;
    }
    groupOpenCount = open;
    groupDoneCount = done;
    groupCanceledCount = canceled;
  }

  const serverOpenCount =
    isCurrent && found.openCount !== undefined ? found.openCount : groupOpenCount;

  const counts: SpaceItemCounts =
    isCurrent && found.openCount !== undefined
      ? {
          open: found.openCount,
          done: (found.doneCount ?? 0) + hiddenCompletedCount,
          canceled: found.canceledCount ?? 0,
        }
      : groupOpenCount !== undefined
        ? {
            open: Math.max(loadedOpen, groupOpenCount),
            done: Math.max(loadedDone, groupDoneCount ?? 0) + hiddenCompletedCount,
            canceled: Math.max(loadedCanceled, groupCanceledCount ?? 0),
          }
        : {
            open: loadedOpen + (loadedDone === 0 && loadedCanceled === 0 ? remaining : 0),
            done: loadedDone + hiddenCompletedCount,
            canceled: loadedCanceled,
          };

  const hasMissingOpenItems =
    remaining > 0 && (serverOpenCount === undefined ? true : loadedOpen < serverOpenCount);

  return {
    ...found,
    items,
    groupCounts: isCurrent && remaining > 0 ? found.groupCounts : undefined,
    subtaskCounts: shown.subtaskCounts,
    activeBlockerCounts: shown.activeBlockerCounts,
    activeBlockingCounts: shown.activeBlockingCounts,
    isLoaded: shown.isLoaded,
    /** How many match in the loaded query (excluding older done items tucked behind Show). */
    count: items.length + remaining,
    /** Open, done (including older done tucked behind Show), and canceled totals. */
    counts,
    hiddenCompletedCount,
    hiddenCompletedByStatus,
    recentCompletedCutoff,
    hasMissingOpenItems,
    remaining,
  };
}

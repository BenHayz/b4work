import type { Item, TodaySummary, UpdateItemInput } from "@b4work/contracts";
import { diffDateKeys, isValidCalendarDateKey, shiftDateKey } from "@b4work/contracts/date";
import {
  normalizeStartTime,
  parseScheduledForInput,
  reconcileScheduleAndWaiting,
} from "@b4work/contracts/schedule";
import { type QueryClient, useMutation, useQueryClient } from "@tanstack/react-query";
import { ApiError, api, type UndoBatchResponse } from "./api.ts";
import { describeBatchUndoOutcome, normalizeUndoBatchResponse } from "./batchUndoText.ts";
import { queryKeys } from "./queryKeys.ts";
import { isCalendarEvent } from "./timeOfDay.ts";
import { useToast } from "./toast.tsx";

/**
 * New values for an item. They count, whatever else has changed about it meanwhile. What has several
 * parts, such as its labels, needs a function, so that a part from someone else doesn't get lost. It
 * may also get an item that has the change already.
 */
export type ItemChange = UpdateItemInput | ((item: Item) => UpdateItemInput);

/** Somebody else can change an item between the moment that it is loaded and the one it is saved. */
const MOST_TRIES = 3;

interface QueuedChange {
  change: ItemChange;
  optimistic: boolean;
}

interface Queue {
  /** What is still on its way, in this order. */
  changes: QueuedChange[];
  last: Promise<unknown>;
}

/** The changes of each item. Each one waits for those before it. */
const queues = new Map<string, Queue>();
/** Last server-confirmed (or pre-mutation) snapshot per item while mutations are queued. */
const baselines = new Map<string, Item>();

export function resetItemMutationStateForTests(): void {
  queues.clear();
  baselines.clear();
}

/** What the lists of items and the item panel have loaded. */
interface LoadedItems {
  items?: Item[];
  item?: Item;
  parent?: Item | null;
  subtasks?: Item[];
  blockedBy?: Item[];
  blocking?: Item[];
}

const TODAY_ITEM_LISTS = [
  "needsMeItems",
  "dueItems",
  "rolloverItems",
  "scheduledItems",
  "waitingOnAgentItems",
] as const;

/** Never overwrite a 404 query with cached data, or a deleted item would reappear on screen. */
const isNotMissingQuery = (query: { state: { error: unknown } }) =>
  !(query.state.error instanceof ApiError && query.state.error.status === 404);

/** Changes an item wherever it is loaded: in lists, on Today, and in the panel, also as a subtask there. */
function changeLoaded(queryClient: QueryClient, id: string, change: (item: Item) => Item): void {
  queryClient.setQueriesData<LoadedItems>(
    { queryKey: queryKeys.itemsPrefix, predicate: isNotMissingQuery },
    (loaded) => {
      if (!loaded) return loaded;
      const next = { ...loaded };
      let isIn = false;
      for (const key of ["items", "subtasks", "blockedBy", "blocking"] as const) {
        const list = loaded[key];
        if (!Array.isArray(list) || !list.some((item) => item.id === id)) continue;
        next[key] = list.map((item) => (item.id === id ? change(item) : item));
        isIn = true;
      }
      for (const key of ["item", "parent"] as const) {
        const item = loaded[key];
        if (item?.id !== id) continue;
        next[key] = change(item);
        isIn = true;
      }
      return isIn ? next : loaded;
    },
  );

  queryClient.setQueriesData<{ summary: TodaySummary }>(
    { queryKey: queryKeys.todayPrefix, predicate: isNotMissingQuery },
    (loaded) => {
      if (!loaded?.summary) return loaded;
      const nextSummary = { ...loaded.summary };
      let isIn = false;
      for (const key of TODAY_ITEM_LISTS) {
        const list = loaded.summary[key];
        if (!Array.isArray(list) || !list.some((item) => item.id === id)) continue;
        nextSummary[key] = list.map((item) => (item.id === id ? change(item) : item));
        isIn = true;
      }
      return isIn ? { ...loaded, summary: nextSummary } : loaded;
    },
  );
}

/** Finds the currently cached version of an item, so an optimistic update can roll back if offline. */
function findCachedItem(queryClient: QueryClient, id: string): Item | undefined {
  for (const [, loaded] of queryClient.getQueriesData<LoadedItems>({
    queryKey: queryKeys.itemsPrefix,
  })) {
    if (!loaded) continue;
    if (loaded.item?.id === id) return loaded.item;
    if (loaded.parent?.id === id) return loaded.parent;
    for (const key of ["items", "subtasks", "blockedBy", "blocking"] as const) {
      const hit = loaded[key]?.find((item) => item.id === id);
      if (hit) return hit;
    }
  }
  for (const [, loaded] of queryClient.getQueriesData<{ summary: TodaySummary }>({
    queryKey: queryKeys.todayPrefix,
  })) {
    if (!loaded?.summary) continue;
    for (const key of TODAY_ITEM_LISTS) {
      const hit = loaded.summary[key]?.find((item) => item.id === id);
      if (hit) return hit;
    }
  }
  return undefined;
}

const patchFor = (item: Item, change: ItemChange): UpdateItemInput =>
  typeof change === "function" ? change(item) : change;

/** What a change makes of an item. The server can do more, such as ending what it waited for. */
function withChange(item: Item, change: ItemChange): Item {
  const { fields = {}, startTime: patchStartTime, ...rest } = patchFor(item, change);
  const values = Object.entries({ ...item.fields, ...fields }).filter(
    ([, value]) => value !== null,
  );
  const isMoving = rest.spaceId !== undefined && rest.spaceId !== item.spaceId;
  const parentChanged = rest.parentId !== undefined && rest.parentId !== item.parentId;
  const repeatChanged =
    rest.repeatRule !== undefined &&
    JSON.stringify(rest.repeatRule) !== JSON.stringify(item.repeatRule);
  const parsedSchedule =
    typeof rest.scheduledFor === "string" ? parseScheduledForInput(rest.scheduledFor) : null;
  const resolvedScheduledFor =
    rest.scheduledFor === undefined
      ? undefined
      : rest.scheduledFor === null
        ? null
        : (parsedSchedule?.dateKey ?? rest.scheduledFor);
  const resolvedStartTime =
    patchStartTime !== undefined
      ? patchStartTime === null
        ? null
        : normalizeStartTime(patchStartTime)
      : parsedSchedule?.startTime !== undefined && parsedSchedule.startTime !== null
        ? parsedSchedule.startTime
        : undefined;
  let nextMeta = rest.meta !== undefined ? rest.meta : item.meta;
  if (resolvedStartTime !== undefined) {
    if (resolvedStartTime === null) {
      const { startTime: _omitStartTime, ...restMeta } = nextMeta;
      nextMeta = restMeta;
    } else {
      nextMeta = { ...nextMeta, startTime: resolvedStartTime };
    }
  }
  if (repeatChanged && rest.meta === undefined && "recurrenceAnchorDay" in nextMeta) {
    const { recurrenceAnchorDay: _omitAnchorDay, ...restMeta } = nextMeta;
    nextMeta = restMeta;
  }
  const scheduleWaiting = reconcileScheduleAndWaiting(
    { scheduledFor: item.scheduledFor, waitingOn: item.waitingOn },
    {
      ...(resolvedScheduledFor !== undefined ? { scheduledFor: resolvedScheduledFor } : {}),
      ...(rest.waitingOn !== undefined ? { waitingOn: rest.waitingOn } : {}),
    },
  );
  const hasExplicitEndDate = rest.meta !== undefined && Object.hasOwn(rest.meta, "endDate");
  if (!hasExplicitEndDate && scheduleWaiting.scheduledFor !== item.scheduledFor) {
    if (scheduleWaiting.scheduledFor === null) {
      if ("endDate" in nextMeta) {
        const { endDate: _omitEndDate, ...restMeta } = nextMeta;
        nextMeta = restMeta;
      }
    } else if (item.scheduledFor !== null) {
      const prevEndDate = nextMeta.endDate;
      if (typeof prevEndDate === "string") {
        if (isValidCalendarDateKey(prevEndDate) && prevEndDate >= item.scheduledFor) {
          const deltaDays = diffDateKeys(item.scheduledFor, scheduleWaiting.scheduledFor);
          nextMeta = { ...nextMeta, endDate: shiftDateKey(prevEndDate, deltaDays) };
        } else {
          const { endDate: _omitEndDate, ...restMeta } = nextMeta;
          nextMeta = restMeta;
        }
      }
    } else if ("endDate" in nextMeta && typeof nextMeta.endDate === "string") {
      const { endDate: _omitEndDate, ...restMeta } = nextMeta;
      nextMeta = restMeta;
    }
  }
  const clearedScheduleOptimistically =
    scheduleWaiting.scheduledFor === null &&
    (resolvedScheduledFor === null || rest.waitingOn === "date");
  if (clearedScheduleOptimistically && "startTime" in nextMeta) {
    const { startTime: _omitStartTime, ...restMeta } = nextMeta;
    nextMeta = restMeta;
  } else if (
    rest.daySlot !== undefined &&
    resolvedStartTime === undefined &&
    !isCalendarEvent({ meta: nextMeta, externalRef: item.externalRef }) &&
    "startTime" in nextMeta
  ) {
    const { startTime: _omitStartTime, ...restMeta } = nextMeta;
    nextMeta = restMeta;
  }
  const clearedWaitingOptimistically =
    rest.waitingNote === undefined &&
    scheduleWaiting.waitingOn === null &&
    (item.waitingOn !== null || rest.waitingOn === null);
  if (
    rest.meta === undefined &&
    "agentSilentSince" in nextMeta &&
    (scheduleWaiting.waitingOn === null ||
      (item.waitingOn === "me" && scheduleWaiting.waitingOn === "agent"))
  ) {
    const { agentSilentSince: _omitSilentSince, ...restMeta } = nextMeta;
    nextMeta = restMeta;
  }
  return {
    ...item,
    ...(isMoving ? { statusId: null, ...(rest.spaceId === null ? { projectId: null } : {}) } : {}), // Every Space has its own statuses and lists
    ...(parentChanged ? { parentTitle: null } : {}),
    ...Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== undefined)),
    ...(clearedScheduleOptimistically
      ? { daySlot: null }
      : rest.daySlot === undefined && resolvedStartTime !== undefined && resolvedStartTime !== null
        ? { daySlot: null }
        : {}),
    ...scheduleWaiting,
    ...(clearedWaitingOptimistically ? { waitingNote: null } : {}),
    meta: nextMeta,
    fields: Object.fromEntries(values),
  };
}

/** Captures the current cached snapshot before optimistic patches mutate it. */
function captureBaseline(queryClient: QueryClient, id: string): void {
  if (baselines.has(id)) return;
  const cached = findCachedItem(queryClient, id);
  if (cached) baselines.set(id, cached);
}

export type ItemUpdateResponse = Awaited<ReturnType<typeof api.updateItem>>;

/** Saves a change after those that are on their way already, and shows what came out of it. */
function inQueue<T extends { item: Item }>(
  queryClient: QueryClient,
  id: string,
  change: ItemChange,
  save: () => Promise<T>,
  options: { optimistic?: boolean } = {},
): Promise<T> {
  const optimistic = options.optimistic ?? true;
  if (optimistic) captureBaseline(queryClient, id);
  const queue = queues.get(id) ?? { changes: [], last: Promise.resolve() };
  queues.set(id, queue);
  queue.changes.push({ change, optimistic });
  const saving = queue.last.then(save).then(
    (saved) => {
      queue.changes.shift();
      baselines.set(id, saved.item);
      changeLoaded(queryClient, id, () =>
        queue.changes.reduce((acc, entry) => withChange(acc, entry.change), saved.item),
      );
      if (queue.changes.length === 0) {
        queues.delete(id);
        baselines.delete(id);
      }
      return saved;
    },
    (error) => {
      const failed = queue.changes.shift();
      const isNotFound = error instanceof ApiError && error.status === 404;
      if (isNotFound) {
        baselines.delete(id);
        void queryClient.invalidateQueries({ queryKey: queryKeys.item(id) });
        void queryClient.invalidateQueries({ queryKey: queryKeys.itemsPrefix });
        void queryClient.invalidateQueries({ queryKey: queryKeys.todayPrefix });
        void queryClient.invalidateQueries({ queryKey: queryKeys.trashPrefix });
      } else {
        const base = baselines.get(id);
        if (base && (failed?.optimistic || queue.changes.some((entry) => entry.optimistic))) {
          changeLoaded(queryClient, id, () =>
            queue.changes.reduce((acc, entry) => withChange(acc, entry.change), base),
          );
        }
      }
      if (queue.changes.length === 0) {
        queues.delete(id);
        baselines.delete(id);
      }
      throw error;
    },
  );
  queue.last = saving.catch(() => {}); // One that failed doesn't stop the others
  return saving;
}

export function queueItemUpdate(
  queryClient: QueryClient,
  id: string,
  change: ItemChange,
  options?: { batchId?: string },
): Promise<ItemUpdateResponse> {
  return inQueue(queryClient, id, change, async () => {
    if (typeof change !== "function") return api.updateItem(id, change, options);
    for (let tries = 1; ; tries += 1) {
      const { item } = await api.getItem(id);
      const patch = { ...change(item), expectedVersion: item.version };
      try {
        return await api.updateItem(id, patch, options);
      } catch (error) {
        // An agent was a little faster
        const isOutdated = error instanceof ApiError && error.status === 409;
        if (!isOutdated || tries === MOST_TRIES) throw error;
      }
    }
  });
}

/** Saves the title or the notes. The version says which text they are based on, if that matters. */
export function queueItemText(
  queryClient: QueryClient,
  id: string,
  text: Pick<UpdateItemInput, "title" | "description" | "expectedVersion">,
  options?: { batchId?: string },
): Promise<{ item: Item }> {
  // It doesn't show before it is saved, because it may have to be brought together with another one
  return inQueue(queryClient, id, {}, () => api.updateItem(id, text, options), {
    optimistic: false,
  });
}

/** Goes on to the next day that an item repeats. */
export function queueItemSkip(
  queryClient: QueryClient,
  id: string,
  options?: { batchId?: string },
): Promise<{ item: Item }> {
  return inQueue(queryClient, id, {}, () => api.skipItemOccurrence(id, options), {
    optimistic: false,
  });
}

export function invalidateWorkspaceItemQueries(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: queryKeys.itemsPrefix });
  void queryClient.invalidateQueries({ queryKey: queryKeys.todayPrefix });
  void queryClient.invalidateQueries({ queryKey: queryKeys.cyclesPrefix });
  void queryClient.invalidateQueries({ queryKey: queryKeys.metricsPrefix });
  void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix });
  void queryClient.invalidateQueries({ queryKey: queryKeys.pageBacklinksPrefix });
  void queryClient.invalidateQueries({ queryKey: queryKeys.trashPrefix });
  void queryClient.invalidateQueries({ queryKey: queryKeys.spaceOverviewPrefix });
  void queryClient.invalidateQueries({ queryKey: queryKeys.projectsPrefix });
  void queryClient.invalidateQueries({ queryKey: queryKeys.spaceProjectsPrefix });
}

/** For what says that something isn't saved yet. */
export const UPDATE_ITEM = ["update-item"] as const;

/** Changes an item, and shows it right away. */
export function useUpdateItem() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: UPDATE_ITEM,
    mutationFn: ({ id, patch, batchId }: { id: string; patch: ItemChange; batchId?: string }) =>
      queueItemUpdate(queryClient, id, patch, batchId ? { batchId } : undefined),
    onMutate: ({ id, patch }) => {
      captureBaseline(queryClient, id);
      changeLoaded(queryClient, id, (item) => withChange(item, patch));
    },
    onSettled: (saved, _error, { id }) => {
      // The last one of several does this, because the server doesn't know of those after it yet
      if (!queues.has(id)) invalidateWorkspaceItemQueries(queryClient);
      if (saved?.movedPagesCount) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.pagesPrefix });
      }
    },
  });
}

/** Everything that an undo can change. */
export function invalidateUndoableQueries(queryClient: QueryClient): void {
  invalidateWorkspaceItemQueries(queryClient);
  void queryClient.invalidateQueries({ queryKey: queryKeys.spacesPrefix });
  void queryClient.invalidateQueries({ queryKey: queryKeys.pagesPrefix });
  void queryClient.invalidateQueries({ queryKey: queryKeys.pageTemplates() });
  void queryClient.invalidateQueries({ queryKey: queryKeys.habitsPrefix });
  void queryClient.invalidateQueries({ queryKey: queryKeys.focusPrefix });
  void queryClient.invalidateQueries({ queryKey: queryKeys.smartViews() });
  void queryClient.invalidateQueries({ queryKey: queryKeys.proposalsPrefix });
  void queryClient.invalidateQueries({ queryKey: queryKeys.standingOrdersPrefix });
  void queryClient.invalidateQueries({ queryKey: queryKeys.events() });
  void queryClient.invalidateQueries({ queryKey: queryKeys.batchesPrefix });
}

export function useSafeUndo() {
  const queryClient = useQueryClient();
  const toast = useToast();
  const invalidateUndoQueries = () => invalidateUndoableQueries(queryClient);

  const undoEventMutation = useMutation({
    mutationFn: (eventId: string) => api.undoEvent(eventId),
    onSuccess: invalidateUndoQueries,
  });

  const undoBatchMutation = useMutation({
    mutationFn: ({
      batchId,
      forceDeleteIds,
    }: {
      batchId: string;
      forceDeleteIds?: readonly string[];
    }) =>
      forceDeleteIds?.length ? api.undoBatch(batchId, { forceDeleteIds }) : api.undoBatch(batchId),
    onSuccess: invalidateUndoQueries,
  });

  const redoBatchMutation = useMutation({
    mutationFn: (batchId: string) => api.redoBatch(batchId),
    onSuccess: invalidateUndoQueries,
  });

  const redoUndoBatchMutation = useMutation({
    mutationFn: (undoBatchId: string) => api.redoUndoBatch(undoBatchId),
    onSuccess: invalidateUndoQueries,
  });

  const runUndoBatch = (
    batchId: string,
    callbacks?: {
      forceDeleteIds?: readonly string[];
      onSuccess?: (res: UndoBatchResponse) => void;
    },
  ) => {
    void undoBatchMutation.mutateAsync({ batchId, forceDeleteIds: callbacks?.forceDeleteIds }).then(
      (res) => {
        if (callbacks?.onSuccess) {
          callbacks.onSuccess(res);
          return;
        }
        const norm = normalizeUndoBatchResponse(res);
        if (!norm.isPartial) return;
        const message = describeBatchUndoOutcome(res);
        const redoAction = () =>
          norm.undoBatchId
            ? redoUndoBatchMutation.mutate(norm.undoBatchId)
            : redoBatchMutation.mutate(batchId);
        if (norm.keptCreated.length > 0) {
          const ids = norm.keptCreated.map((k) => k.id);
          toast.push({
            tone: "info",
            message,
            actionLabel: "Delete it too",
            onAction: () => runUndoBatch(batchId, { forceDeleteIds: ids }),
            ...(norm.undoneCount > 0
              ? { secondaryActionLabel: "Redo", onSecondaryAction: redoAction }
              : {}),
          });
          return;
        }
        toast.push({
          tone: "info",
          message,
          ...(norm.undoneCount > 0 ? { actionLabel: "Redo", onAction: redoAction } : {}),
        });
      },
      () => {
        // Error surfaced via global MutationCache handler
      },
    );
  };

  return {
    undoEvent: (eventId: string) => undoEventMutation.mutate(eventId),
    undoBatch: runUndoBatch,
    redoBatch: (batchId: string) => redoBatchMutation.mutate(batchId),
    redoUndoBatch: (undoBatchId: string) => redoUndoBatchMutation.mutate(undoBatchId),
  };
}

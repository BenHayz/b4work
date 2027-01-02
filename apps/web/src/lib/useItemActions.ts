import type {
  BootstrapPayload,
  Item,
  ItemPriority,
  Space,
  Status,
  UpdateItemInput,
} from "@b4work/contracts";
import { agentLabelForNotice } from "@b4work/contracts/agents";
import { shiftDateKey } from "@b4work/contracts/date";
import { appendSentence, formatSingleEndedRepeatNote } from "@b4work/contracts/recurrence";
import { countOf } from "@b4work/contracts/words";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef } from "react";
import { api } from "./api.ts";
import { createClientBatchId } from "./batchId.ts";
import { dayInWords, useTodayDateKey } from "./date.ts";
import { isItemOpen } from "./items.ts";
import { formatMoveItemToast } from "./moveToast.ts";
import { queryKeys } from "./queryKeys.ts";
import { useT3 } from "./t3.ts";
import { useCompleteOpenSubtasks } from "./useCompleteOpenSubtasks.ts";
import { useFocusTimer } from "./useFocusTimer.ts";
import {
  type ItemChange,
  type ItemUpdateResponse,
  invalidateWorkspaceItemQueries,
  queueItemSkip,
  useUpdateItem,
} from "./useItemMutations.ts";
import { useOfferUndo, useUndoableChange } from "./useUndoableChange.ts";

type ChangeToast =
  | string
  | {
      message: string;
      next?: { label: string; run: () => void };
    };

/** What a click or a key does to an item in a list. Whatever makes it leave the list can be undone. */
export function useItemActions() {
  const queryClient = useQueryClient();
  const todayKey = useTodayDateKey();
  const offerUndo = useOfferUndo();
  const update = useUpdateItem();
  const otherChange = useUndoableChange();
  const completeSubtasks = useCompleteOpenSubtasks();
  const timer = useFocusTimer();
  const t3 = useT3();
  const acceptingIds = useRef(new Set<string>());
  const acceptMutation = useMutation({
    mutationFn: async (params: { item: Item; hasChat: boolean; agentNoticeName: string }) => {
      const { item } = params;
      return api.replyToItem(item.id, {
        body: "Looks good",
        handback: "complete",
        kind: "approved",
        expectedVersion: item.version,
      });
    },
    onSuccess: (res, { item, hasChat, agentNoticeName }) => {
      invalidateWorkspaceItemQueries(queryClient);
      void queryClient.invalidateQueries({ queryKey: queryKeys.batchesPrefix });
      void queryClient.invalidateQueries({ queryKey: queryKeys.itemTimelinePrefix });
      const baseMessage = hasChat
        ? `Completed "${item.title}"`
        : `Completed "${item.title}". ${agentNoticeName} wasn't notified automatically`;
      const resolved = withOpenSubtasksHint(baseMessage, res.openSubtaskIds);
      if (typeof resolved === "string") {
        offerUndo(resolved, res.batchId, { topic: "completed" });
      } else {
        offerUndo(resolved.message, res.batchId, { topic: "completed", next: resolved.next });
      }
    },
    onSettled: (_data, _err, { item }) => {
      acceptingIds.current.delete(item.id);
    },
  });

  function save(item: Item, patch: UpdateItemInput): void {
    update.mutate({ id: item.id, patch });
  }

  function withOpenSubtasksHint(
    baseMessage: string,
    openSubtaskIds?: readonly string[],
  ): ChangeToast {
    if (!openSubtaskIds || openSubtaskIds.length === 0) return baseMessage;
    const n = openSubtaskIds.length;
    return {
      message: `${baseMessage}. ${countOf(n, "subtask")} ${n === 1 ? "is" : "are"} still open`,
      next: {
        label: "Complete them",
        run: () => completeSubtasks.mutate(openSubtaskIds),
      },
    };
  }

  function change(
    item: Item,
    patch: ItemChange,
    message: string | ((res: ItemUpdateResponse) => ChangeToast),
    topic?: string,
    batchId = createClientBatchId(),
    next?: { label: string; run: () => void },
  ): void {
    update.mutateAsync({ id: item.id, patch, batchId }).then(
      (res) => {
        const resolved = typeof message === "function" ? message(res) : message;
        if (typeof resolved === "string") {
          offerUndo(resolved, batchId, { topic, next });
        } else {
          offerUndo(resolved.message, batchId, { topic, next: resolved.next ?? next });
        }
      },
      // Every failed change already shows a message
      () => {},
    );
  }

  function toggleDone(item: Item): void {
    if (item.completedAt) {
      save(item, { completedAt: null });
      return;
    }
    const completedAt = new Date().toISOString();
    change(
      item,
      { completedAt },
      (res) =>
        withOpenSubtasksHint(
          res.lastOccurrence
            ? `Completed "${item.title}". That was the last time.`
            : `Completed "${item.title}"`,
          res.openSubtaskIds,
        ),
      "completed",
    );
  }

  /** Accepts handed-in agent work ("Looks good"): completes it and logs an `approved` comment in one undoable batch. */
  function acceptWork(item: Item): void {
    if (item.completedAt || acceptingIds.current.has(item.id)) return;
    acceptingIds.current.add(item.id);
    acceptMutation.mutate({
      item,
      hasChat: t3.hasChat(item),
      agentNoticeName: agentLabelForNotice(item, { capitalize: true }),
    });
  }

  function schedule(
    item: Item,
    dateKey: string,
    /** Several changes with the same batch id are undone together. */
    options: { topic?: string; batchId?: string } = {},
  ): void {
    if (item.scheduledFor === dateKey && item.waitingOn !== "date") return;
    change(
      item,
      { scheduledFor: dateKey },
      `Scheduled "${item.title}" for ${dayInWords(dateKey, todayKey)}`,
      options.topic,
      options.batchId,
    );
  }

  function unschedule(item: Item): void {
    if (item.scheduledFor === null) return;
    change(item, { scheduledFor: null }, `Unscheduled "${item.title}"`);
  }

  function moveToLater(item: Item): void {
    if (item.scheduledFor === null && item.waitingOn === "date" && item.type !== "intake") return;
    change(item, { waitingOn: "date" }, `Moved "${item.title}" to Later`);
  }

  function findSpaceName(spaceId: string | null): string | null {
    if (!spaceId) return null;
    for (const [, data] of queryClient.getQueriesData<BootstrapPayload>({
      queryKey: queryKeys.bootstrapPrefix,
    })) {
      const found = data?.spaces.find(({ space }) => space.id === spaceId)?.space.name;
      if (found) return found;
    }
    return null;
  }

  function findSpaceStatuses(spaceId: string | null): readonly Status[] | undefined {
    if (!spaceId) return undefined;
    for (const [, data] of queryClient.getQueriesData<BootstrapPayload>({
      queryKey: queryKeys.bootstrapPrefix,
    })) {
      const found = data?.spaces.find(({ space }) => space.id === spaceId)?.statuses;
      if (found) return found;
    }
    return undefined;
  }

  function findInboxListId(): string | null {
    for (const [, data] of queryClient.getQueriesData<BootstrapPayload>({
      queryKey: queryKeys.bootstrapPrefix,
    })) {
      if (data?.inboxListId) return data.inboxListId;
    }
    return null;
  }

  function moveToSpace(
    item: Item,
    space: Pick<Space, "id" | "name">,
    fromSpace?: Pick<Space, "id" | "name"> | null,
  ): void {
    const spaceId = space.id;
    const isInboxTriage = item.listId === findInboxListId();
    if (item.spaceId === spaceId && !isInboxTriage) return;
    const { title } = item;
    const oldSpaceName = fromSpace?.name ?? findSpaceName(item.spaceId);
    change(item, { spaceId }, (res) =>
      formatMoveItemToast({
        title,
        targetSpaceName: space.name,
        oldSpaceName,
        affectedSubtasks: res.affectedSubtasks,
        movedPagesCount: res.movedPagesCount,
        droppedLabels: res.droppedLabels,
        droppedCycleName: res.droppedCycleName,
        droppedCycles: res.droppedCycles,
        detachedFromParentTitle: res.detachedFromParentTitle,
        archivedBecauseNoCanceledStatus: res.archivedBecauseNoCanceledStatus,
        endedRepeat: res.endedRepeat,
        endedRepeatCount: res.endedRepeatCount,
      }),
    );
  }

  function makeStandalone(item: Item): void {
    if (item.parentId === null) return;
    change(item, { parentId: null }, `"${item.title}" is an item of its own now.`);
  }

  function setParent(item: Item, nextParent: Pick<Item, "id" | "title"> | null): void {
    const nextParentId = nextParent?.id ?? null;
    if (item.parentId === nextParentId) return;
    if (nextParent === null) {
      makeStandalone(item);
      return;
    }
    change(item, { parentId: nextParent.id }, `Moved "${item.title}" under "${nextParent.title}".`);
  }

  function setStatus(item: Item, status: Pick<Status, "id" | "name">): void {
    if (status.id === item.statusId) return;
    change(item, { statusId: status.id }, (res) => {
      const subtasks = res.affectedSubtasks
        ? ` and ${countOf(res.affectedSubtasks, "subtask")}`
        : "";
      const repeatNote = res.lastOccurrence
        ? "That was the last time."
        : formatSingleEndedRepeatNote(res);
      const base = appendSentence(`Moved "${item.title}"${subtasks} to ${status.name}`, repeatNote);
      return withOpenSubtasksHint(base, res.openSubtaskIds);
    });
  }

  function archive(item: Item): void {
    if (item.archivedAt) return;
    const archivedAt = new Date().toISOString();
    change(item, { archivedAt, waitingOn: null }, (res) => {
      const subtasks = res.affectedSubtasks
        ? ` and ${countOf(res.affectedSubtasks, "subtask")}`
        : "";
      return appendSentence(
        `Archived "${item.title}"${subtasks}`,
        formatSingleEndedRepeatNote(res),
      );
    });
  }

  function restore(item: Item): void {
    if (!item.archivedAt) return;
    change(item, { archivedAt: null }, (res) => {
      const subtasks = res.affectedSubtasks
        ? ` and ${countOf(res.affectedSubtasks, "subtask")}`
        : "";
      return `Restored "${item.title}"${subtasks}`;
    });
  }

  /** Goes on to the next day that it repeats, without doing it. */
  function skip(item: Item): void {
    otherChange.mutate({
      run: async (options) => {
        const { id, title } = item;
        const { item: next } = await queueItemSkip(queryClient, id, options);
        const day = next.scheduledFor ?? next.dueAt?.slice(0, 10);
        return `Skipped "${title}"${day ? ` until ${dayInWords(day, todayKey)}` : ""}`;
      },
    });
  }

  /** Its own page can do something before and after that, such as saving what someone has written. */
  function remove(item: Item, around: { before?: () => Promise<void>; after?: () => void } = {}) {
    const hasLiveT3Agent = t3.hasChat(item) && item.waitingOn === "agent";
    otherChange.mutate({
      run: async (options) => {
        await around.before?.();
        const { deletedCount = 1 } = await api.deleteItem(item.id, options);
        around.after?.();
        const subtasks = deletedCount > 1 ? ` and ${countOf(deletedCount - 1, "subtask")}` : "";
        const agentNote = hasLiveT3Agent
          ? ". Its agent keeps working in T3 Code — stop it there."
          : "";
        return `Deleted "${item.title}"${subtasks}${agentNote}`;
      },
    });
  }

  return {
    todayKey,
    /**
     * Anything else. The message says what happened, and offers to undo it. It takes the place of an
     * earlier message on the same topic.
     */
    change,
    toggleDone,
    acceptWork,
    schedule,
    scheduleToday: (item: Item) => schedule(item, todayKey),
    scheduleTomorrow: (item: Item) => schedule(item, shiftDateKey(todayKey, 1)),
    unschedule,
    moveToLater,
    moveToSpace,
    makeStandalone,
    setParent,
    setStatus,
    archive,
    restore,
    skip,
    remove,
    setPriority: (item: Item, priority: ItemPriority) => save(item, { priority }),
    startFocus: (item: Item) => {
      if (isItemOpen(item, findSpaceStatuses(item.spaceId)) && !timer.isBusy) {
        timer.start({ itemId: item.id, plannedMinutes: 25 });
      }
    },
  };
}

export type ItemActions = ReturnType<typeof useItemActions>;

/** The keys of `useListKeyboardNav` that change an item, the same in every list. */
export function itemActionKeys(actions: ItemActions) {
  return {
    onToggleDone: actions.toggleDone,
    onScheduleToday: actions.scheduleToday,
    onScheduleTomorrow: actions.scheduleTomorrow,
    onParkLater: actions.moveToLater,
    onArchive: actions.archive,
    onSetPriority: actions.setPriority,
    onStartFocus: actions.startFocus,
  };
}

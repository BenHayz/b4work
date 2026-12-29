import type { BootstrapPayload } from "@b4work/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { ApiError, api, type GlobalUndoRedoResult } from "./api.ts";
import { describeBatchUndoOutcome, normalizeUndoBatchResponse } from "./batchUndoText.ts";
import { isEditableElement, isFieldGoneSuppressed, isModalOrDialogOpen } from "./shortcutState.ts";
import { keyLabel } from "./shortcuts.ts";
import { useToast } from "./toast.tsx";
import { invalidateUndoableQueries } from "./useItemMutations.ts";
import { getLastSseUserMutationSeq } from "./useLiveSync.ts";

type Direction = "undo" | "redo";

/** One after the other, because each of them has to know what the one before did. */
const scope = { id: "undo-last" };
const topic = "undo";

function isInteractiveTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(
    target.closest(
      'button, a[href], summary, [role="button"], [role="link"], [role="menuitem"], [role="option"]',
    ),
  );
}

export interface UndoLastCallbacks {
  onNavigate?: (path: string) => void;
  onOpenItem?: (itemId: string) => void;
  onOpenPage?: (pageId: string, spaceId?: string | null) => void;
}

/** Takes back the last change in the whole workspace, or does it again. */
export function useUndoLast(
  { recentEvents }: Pick<BootstrapPayload, "recentEvents">,
  callbacks?: UndoLastCallbacks,
) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const callbacksRef = useRef(callbacks);
  callbacksRef.current = callbacks;

  /** Changes that could not be undone and that the user went past, until there is a newer change. */
  const skipped = useRef({
    since: 0,
    undoKeys: [] as string[],
    undoEventIds: [] as string[],
    redoKeys: [] as string[],
  });
  /** Active non-undoable notice waiting for Enter to step past to the earlier change. */
  const pendingNotUndoable = useRef<{ eventId: string } | null>(null);

  const forceDelete = useMutation({
    scope,
    mutationFn: ({ batchId, forceDeleteIds }: { batchId: string; forceDeleteIds: string[] }) =>
      api.undoBatch(batchId, { forceDeleteIds }),
    onSuccess: (res) => {
      invalidateUndoableQueries(queryClient);
      toast.push({
        tone: "info",
        topic,
        message: describeBatchUndoOutcome(res),
      });
    },
  });

  const change = useMutation({
    scope,
    mutationFn: async (direction: Direction) => {
      const lastChange = recentEvents.find(
        ({ actorType, action }) => actorType === "user" && action !== "event.undone",
      );
      const since = Math.max(lastChange?.seq ?? 0, getLastSseUserMutationSeq());
      if (since > skipped.current.since) {
        skipped.current = { since, undoKeys: [], undoEventIds: [], redoKeys: [] };
      }
      if (direction === "undo") {
        return api.undoLatest({
          skipKeys: skipped.current.undoKeys,
          skipEventIds: skipped.current.undoEventIds,
        });
      }
      return api.redoLatest(skipped.current.redoKeys);
    },
    onSuccess: ({ result }, direction) => {
      pendingNotUndoable.current = null;
      if (!result) {
        toast.push({ tone: "info", topic, message: `Nothing to ${direction}` });
        return;
      }

      if (result.status === "not_undoable") {
        const shortcut = keyLabel("undo") || "⌘Z";
        const message = result.summary.replace("⌘Z", shortcut);
        const eventId = result.eventId;
        pendingNotUndoable.current = { eventId };
        toast.push({
          tone: "info",
          topic,
          message,
          actionLabel: result.linkLabel,
          onAction: () => {
            pendingNotUndoable.current = null;
            callbacksRef.current?.onNavigate?.(result.linkPath);
          },
          secondaryActionLabel: "Undo earlier change",
          onSecondaryAction: () => {
            pendingNotUndoable.current = null;
            if (!skipped.current.undoEventIds.includes(eventId)) {
              skipped.current.undoEventIds.push(eventId);
            }
            change.mutate("undo");
          },
          onDismiss: () => {
            if (pendingNotUndoable.current?.eventId === eventId) {
              pendingNotUndoable.current = null;
            }
          },
        });
        return;
      }

      invalidateUndoableQueries(queryClient);
      if (direction === "redo") {
        toast.push({ tone: "info", topic, message: `Redid: ${result.summary}` });
        return;
      }
      skipped.current.redoKeys = [];

      if (result.kind === "batch") {
        const norm = normalizeUndoBatchResponse({
          events: result.events,
          undoBatchId: result.undoBatchId,
          totalCount: result.totalCount,
          undoneCount: result.undoneCount,
          alreadyRevertedCount: result.alreadyRevertedCount,
          skipped: result.skipped,
          keptCreated: result.keptCreated,
        });
        if (norm.undoneCount === 0 && !skipped.current.undoKeys.includes(result.targetKey)) {
          skipped.current.undoKeys.push(result.targetKey);
        }
        if (norm.isPartial) {
          const message = describeBatchUndoOutcome(norm);
          const batchId = result.batchId;
          if (norm.keptCreated.length > 0 && batchId) {
            const ids = norm.keptCreated.map((k) => k.id);
            toast.push({
              tone: "info",
              topic,
              message,
              actionLabel: "Delete it too",
              onAction: () => forceDelete.mutate({ batchId, forceDeleteIds: ids }),
              ...(norm.undoneCount > 0
                ? {
                    secondaryActionLabel: "Redo",
                    onSecondaryAction: () => redoThis.mutate(result),
                  }
                : {}),
            });
            return;
          }
          const firstKept = norm.skipped[0];
          const openKept =
            firstKept?.entityType === "item" && callbacksRef.current?.onOpenItem
              ? () => callbacksRef.current?.onOpenItem?.(firstKept.id)
              : firstKept?.entityType === "page" && callbacksRef.current?.onOpenPage
                ? () => callbacksRef.current?.onOpenPage?.(firstKept.id, firstKept.spaceId)
                : undefined;
          toast.push({
            tone: "info",
            topic,
            message,
            actionLabel: norm.undoneCount > 0 ? "Redo" : undefined,
            onAction: norm.undoneCount > 0 ? () => redoThis.mutate(result) : undefined,
            secondaryActionLabel: openKept && firstKept ? `Open “${firstKept.title}”` : undefined,
            onSecondaryAction: openKept,
          });
          return;
        }
      }

      toast.push({
        tone: "info",
        topic,
        message: `Undid: ${result.summary}`,
        actionLabel: "Redo",
        onAction: () => redoThis.mutate(result),
      });
    },
    meta: { showsOwnError: true },
    onError: (error, direction) => {
      pendingNotUndoable.current = null;
      const target = error instanceof ApiError ? error.details?.targetKey : undefined;
      const list = direction === "undo" ? skipped.current.undoKeys : skipped.current.redoKeys;
      const canSkip = typeof target === "string" && !list.includes(target);
      toast.push({
        tone: "error",
        topic,
        message: error.message,
        actionLabel: canSkip ? `Leave it, and ${direction} the one before` : undefined,
        onAction: canSkip
          ? () => {
              list.push(target);
              change.mutate(direction);
            }
          : undefined,
      });
    },
  });

  // Pressing Enter while the non-undoable ⌘Z notice is shown steps past it to the earlier change.
  const triggerUndo = change.mutate;
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const pending = pendingNotUndoable.current;
      if (!pending) return;
      if (
        event.key !== "Enter" ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.shiftKey ||
        event.defaultPrevented ||
        isFieldGoneSuppressed(event) ||
        isModalOrDialogOpen() ||
        isEditableElement(event.target) ||
        isInteractiveTarget(event.target)
      ) {
        return;
      }
      event.preventDefault();
      pendingNotUndoable.current = null;
      if (!skipped.current.undoEventIds.includes(pending.eventId)) {
        skipped.current.undoEventIds.push(pending.eventId);
      }
      triggerUndo("undo");
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [triggerUndo]);

  /** For the button in the message, which means that change and not the last one. */
  const redoThis = useMutation({
    scope,
    mutationFn: async (undone: GlobalUndoRedoResult) => {
      if (undone.kind === "batch" && undone.undoBatchId) {
        await api.redoUndoBatch(undone.undoBatchId);
      } else if (undone.kind === "batch" && undone.batchId) {
        await api.redoBatch(undone.batchId);
      } else if (undone.undoEventId) {
        await api.undoEvent(undone.undoEventId);
      }
    },
    onSuccess: (_result, { summary }) => {
      invalidateUndoableQueries(queryClient);
      toast.push({ tone: "info", topic, message: `Redid: ${summary}` });
    },
  });

  return { undo: () => change.mutate("undo"), redo: () => change.mutate("redo") };
}

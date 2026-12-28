import type {
  CompleteFocusSessionInput,
  FocusSession,
  Item,
  LogManualFocusSessionInput,
  UpdateFocusSessionInput,
} from "@b4work/contracts";
import { formatDuration } from "@b4work/contracts/date";
import { focusExtendBaseMinutes, MAX_FOCUS_MINUTES } from "@b4work/contracts/focus";
import { countOf } from "@b4work/contracts/words";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { api } from "./api.ts";
import { prepareChime } from "./chime.ts";
import { computeFocusCountdown, focusLabel } from "./focusFormat.ts";
import { queryKeys } from "./queryKeys.ts";
import { queueItemUpdate } from "./useItemMutations.ts";
import { useStoredState } from "./useStoredState.ts";
import { useUndoableChange } from "./useUndoableChange.ts";

export { MAX_FOCUS_MINUTES };

/**
 * What the user can do with the focus timer. Each of these says what it did, and can be undone. The
 * answer is whether it worked.
 */
export function useFocusTimer() {
  const queryClient = useQueryClient();
  const { mutateAsync, isPending, error } = useUndoableChange();
  const checkInMutation = useMutation({
    mutationFn: (id: string) => api.checkInFocus(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix });
      void queryClient.invalidateQueries({ queryKey: queryKeys.focusPrefix });
    },
  });
  const change = (run: (options: { batchId: string }) => Promise<string>) =>
    mutateAsync({ run, topic: "focus" }).then(
      () => true,
      // Every failed change already shows a message
      () => false,
    );

  return {
    isBusy: isPending || checkInMutation.isPending,
    /** For a dialog, which covers the message about it. */
    error: error ?? checkInMutation.error,

    start: (input: { plannedMinutes?: number | null; itemId?: string; label?: string }) => {
      prepareChime();
      return change(async (options) => {
        const { session } = await api.startFocus(input, options);
        const subject = input.itemId || input.label ? ` on "${focusLabel(session)}"` : "";
        return session.plannedMinutes === null
          ? `Focusing${subject} until you stop`
          : `Focusing${subject} for ${countOf(session.plannedMinutes, "minute")}`;
      });
    },

    pause: (session: FocusSession) =>
      change(async (options) => {
        await api.pauseFocus(session.id, options);
        return "Paused the focus timer";
      }),

    resume: (session: FocusSession) =>
      change(async (options) => {
        await api.resumeFocus(session.id, options);
        return "Resumed the focus timer";
      }),

    checkIn: (session: FocusSession) =>
      checkInMutation.mutateAsync(session.id).then(
        () => true,
        () => false,
      ),

    extend: (session: FocusSession, minutes: number) =>
      change(async (options) => {
        const { session: longer, addedMinutes } = await api.extendFocus(
          session.id,
          minutes,
          options,
        );
        const added =
          addedMinutes ??
          Math.max(0, (longer.plannedMinutes ?? 0) - focusExtendBaseMinutes(session, Date.now()));
        return `Added ${countOf(added, "minute")} to the timer`;
      }),

    /** Counts the time that has passed, unless `actualMinutes` says otherwise. Can also complete the item. */
    finish: (
      session: FocusSession,
      input: Omit<CompleteFocusSessionInput, "id"> = {},
      item?: Item,
    ) =>
      change(async (options) => {
        const { session: finished } = await api.completeFocus(session.id, input, options);
        const added = `Added ${formatDuration(finished.actualMinutes)} of focus`;
        if (!item) return added;
        const patch = { completedAt: new Date().toISOString() };
        return queueItemUpdate(queryClient, item.id, patch, options).then(
          () => `${added} and completed "${item.title}"`,
          () => `${added}, but could not complete "${item.title}"`,
        );
      }),

    discard: (session: FocusSession) =>
      change(async (options) => {
        await api.cancelFocus(session.id, options);
        return "Stopped the timer. The time doesn't count.";
      }),

    addByHand: (input: LogManualFocusSessionInput) =>
      change(async (options) => {
        const { session } = await api.logManualFocus(input, options);
        return `Added ${formatDuration(session.actualMinutes)} of focus`;
      }),

    update: (session: FocusSession, patch: UpdateFocusSessionInput) =>
      change(async (options) => {
        await api.updateFocus(session.id, patch, options);
        return "Updated focus session";
      }),

    remove: (session: FocusSession) =>
      change(async (options) => {
        await api.deleteFocus(session.id, options);
        return `Removed ${formatDuration(session.actualMinutes)} of focus`;
      }),
  };
}

/** What someone writes about a session while it still runs. It outlasts the window it is in. */
export function useFocusNote(sessionId: string): [note: string, setNote: (note: string) => void] {
  const [draft, setDraft] = useStoredState("b4work-focus-note", readDraft);
  return [draft.sessionId === sessionId ? draft.note : "", (note) => setDraft({ sessionId, note })];
}

function readDraft(stored: unknown): { sessionId: string; note: string } {
  const { sessionId, note } = (stored ?? {}) as Record<string, unknown>;
  return { sessionId: String(sessionId ?? ""), note: String(note ?? "") };
}

/** Live focus timer state (countdown or count-up, pause-aware), refreshed every second. */
export function useFocusCountdown(session: FocusSession) {
  const [, setTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setTick((t) => t + 1), 1000);
    return () => clearInterval(timer);
  }, []);
  return computeFocusCountdown(session, Date.now());
}

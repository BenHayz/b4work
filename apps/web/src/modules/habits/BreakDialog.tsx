import type { Habit } from "@b4work/contracts";
import { formatHumanDateKey } from "@b4work/contracts/date";
import { countOf } from "@b4work/contracts/words";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { api } from "../../lib/api.ts";
import { createClientBatchId } from "../../lib/batchId.ts";
import { invalidateUndoableQueries } from "../../lib/useItemMutations.ts";
import { useOfferUndo } from "../../lib/useUndoableChange.ts";
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from "../../ui/buttonStyles.ts";
import { DateField } from "../../ui/DateField.tsx";
import { Dialog } from "../../ui/Dialog.tsx";
import { FIELD } from "../../ui/fieldStyles.ts";

/** Starts or updates a break for one habit or for all active habits in scope. */
export function BreakDialog(props: {
  todayKey: string;
  /** Single habit to pause; when omitted, pauses all active habits in scope. */
  habit?: Habit;
  /** Scope when pausing multiple habits at once. */
  spaceId?: string;
  /** Number of active habits that will be paused when `habit` is omitted. */
  habitCount?: number;
  /** Existing end date when changing a break. */
  initialUntil?: string | null;
  onClose: () => void;
}) {
  const { todayKey, habit, spaceId, habitCount = 0, onClose } = props;
  const queryClient = useQueryClient();
  const offerUndo = useOfferUndo();
  const formId = useId();
  const untilId = useId();
  const [until, setUntil] = useState<string>(props.initialUntil ?? "");
  const isInvalidRange = until !== "" && until < todayKey;

  const save = useMutation({
    mutationFn: async () => {
      const batchId = createClientBatchId();
      const to = until || null;
      const res = await api.setHabitsBreak(
        {
          action: "start",
          ...(habit ? { habitIds: [habit.id] } : spaceId ? { spaceId } : {}),
          from: todayKey,
          to,
        },
        { batchId },
      );
      const target = habit ? `“${habit.title}”` : countOf(res.habits.length, "habit");
      const untilText = to ? ` until ${formatHumanDateKey(to)}` : "";
      return {
        batchId: res.batchId,
        changedCount: res.habits.length,
        message: `Paused ${target}${untilText}`,
      };
    },
    onSuccess: (result) => {
      invalidateUndoableQueries(queryClient);
      onClose();
      if (result.changedCount > 0) {
        offerUndo(result.message, result.batchId, {
          topic: habit ? `habit-break:${habit.id}` : "habit-break:all",
        });
      }
    },
    meta: { showsOwnError: true },
  });

  return (
    <Dialog
      title={habit ? `Take a break from “${habit.title}”` : "Take a break"}
      busy={save.isPending}
      onClose={onClose}
      actions={
        <button
          type="submit"
          form={formId}
          disabled={save.isPending || isInvalidRange}
          className={PRIMARY_BUTTON}
        >
          Take a break
        </button>
      }
    >
      <form
        id={formId}
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (isInvalidRange) return;
          save.mutate();
        }}
      >
        <p className="text-xs leading-relaxed text-ink-secondary">
          {habit
            ? "Paused habits stay off Today, keep your weeks in a row, and don't count as missed days."
            : `Pauses ${countOf(habitCount, "active habit")} so they stay off Today, keep your weeks in a row, and don't count as missed days.`}
        </p>
        <div className="space-y-1 text-xs">
          <label htmlFor={untilId} className="block text-ink-secondary">
            Until (optional)
          </label>
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1">
              <DateField
                id={untilId}
                aria-label="Break until"
                value={until}
                onCommit={(dateKey) => setUntil(dateKey ?? "")}
                className={FIELD}
              />
            </div>
            {until && (
              <button type="button" onClick={() => setUntil("")} className={SECONDARY_BUTTON}>
                Until I end it
              </button>
            )}
          </div>
          <p className="text-ink-muted">
            {until
              ? `Back on the day after ${formatHumanDateKey(until)}.`
              : "Leave empty to stay on break until you end it."}
          </p>
          {isInvalidRange && (
            <p role="alert" className="text-danger">
              Pick today or a later day.
            </p>
          )}
        </div>
      </form>
      {save.isError && (
        <p role="alert" className="text-danger">
          {save.error.message}
        </p>
      )}
    </Dialog>
  );
}

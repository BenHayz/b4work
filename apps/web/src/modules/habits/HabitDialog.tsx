import type { Habit, Space } from "@b4work/contracts";
import { describeHowOften, roundHabitValue } from "@b4work/contracts/habits";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { api } from "../../lib/api.ts";
import { createClientBatchId } from "../../lib/batchId.ts";
import { invalidateUndoableQueries } from "../../lib/useItemMutations.ts";
import { useOfferUndo } from "../../lib/useUndoableChange.ts";
import { PRIMARY_BUTTON } from "../../ui/buttonStyles.ts";
import { ColorChoice } from "../../ui/ColorChoice.tsx";
import { Dialog } from "../../ui/Dialog.tsx";
import { FIELD } from "../../ui/fieldStyles.ts";

export type HabitDraft = Pick<Habit, "title" | "targetPerWeek" | "color"> & {
  spaceId: string | null;
  dailyTarget?: number | null;
  unit?: string;
};

/** Makes a habit, or changes one. */
export function HabitDialog(props: {
  /** The one to change. */
  id?: string;
  start: HabitDraft;
  /** Spaces where habits are enabled. */
  spaces: ReadonlyArray<Space>;
  onClose: () => void;
}) {
  const { id, spaces, onClose } = props;
  const queryClient = useQueryClient();
  const offerUndo = useOfferUndo();
  const formId = useId();
  const [initial] = useState({
    ...props.start,
    dailyTarget: props.start.dailyTarget ?? null,
    unit: props.start.unit ?? "",
  });
  const [draft, setDraft] = useState(initial);
  const [targetText, setTargetText] = useState(
    initial.dailyTarget != null ? String(initial.dailyTarget) : "",
  );

  const trimmedTarget = targetText.trim();
  const parsedNumber = trimmedTarget === "" ? null : Number(trimmedTarget);
  const roundedNumber =
    parsedNumber !== null && Number.isFinite(parsedNumber) ? roundHabitValue(parsedNumber) : null;
  const hasInvalidTarget =
    trimmedTarget !== "" &&
    (parsedNumber === null ||
      !Number.isFinite(parsedNumber) ||
      parsedNumber < 0.01 ||
      parsedNumber > 1_000_000 ||
      roundedNumber === null ||
      roundedNumber < 0.01 ||
      roundedNumber > 1_000_000);
  const nextDailyTarget = !hasInvalidTarget ? roundedNumber : null;
  const nextUnit = nextDailyTarget !== null ? draft.unit.trim() : "";

  const isDirty =
    draft.title !== initial.title ||
    draft.targetPerWeek !== initial.targetPerWeek ||
    draft.spaceId !== initial.spaceId ||
    draft.color !== initial.color ||
    targetText !== (initial.dailyTarget != null ? String(initial.dailyTarget) : "") ||
    draft.unit !== initial.unit;

  const title = draft.title.trim();
  const hasSavedChange =
    title !== initial.title.trim() ||
    draft.targetPerWeek !== initial.targetPerWeek ||
    draft.spaceId !== initial.spaceId ||
    draft.color !== initial.color ||
    nextDailyTarget !== initial.dailyTarget ||
    nextUnit !== initial.unit;

  const save = useMutation({
    mutationFn: async () => {
      const input = {
        title,
        targetPerWeek: draft.targetPerWeek,
        spaceId: draft.spaceId,
        color: draft.color,
        dailyTarget: nextDailyTarget,
        unit: nextUnit,
      };
      if (!id) {
        await api.createHabit(input);
        return null;
      }
      const batchId = createClientBatchId();
      const { spaceId: nextSpaceId, ...restInput } = input;
      await api.updateHabit(
        id,
        { ...restInput, ...(nextSpaceId ? { spaceId: nextSpaceId } : {}) },
        { batchId },
      );
      const message =
        draft.targetPerWeek !== initial.targetPerWeek
          ? `Changed "${title}" to ${describeHowOften(draft.targetPerWeek).toLowerCase()}`
          : `Saved changes to "${title}"`;
      return { batchId, message };
    },
    onSuccess: (result) => {
      invalidateUndoableQueries(queryClient);
      onClose();
      if (result) offerUndo(result.message, result.batchId);
    },
    meta: { showsOwnError: true },
  });
  const change = (values: Partial<HabitDraft>) => setDraft({ ...draft, ...values });

  return (
    <Dialog
      title={id ? "Edit habit" : "New habit"}
      busy={save.isPending}
      dirty={isDirty}
      onClose={onClose}
      actions={
        <button
          type="submit"
          form={formId}
          disabled={!title || hasInvalidTarget || save.isPending}
          className={PRIMARY_BUTTON}
        >
          {id ? "Save" : "Add habit"}
        </button>
      }
    >
      <form
        id={formId}
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (hasInvalidTarget) return;
          if (id && !hasSavedChange) {
            onClose();
            return;
          }
          save.mutate();
        }}
      >
        <label className="block space-y-1 text-xs">
          Name
          <input
            required
            dir="auto"
            maxLength={120}
            value={draft.title}
            onChange={(e) => change({ title: e.target.value })}
            className={FIELD}
          />
        </label>
        <label className="block space-y-1 text-xs">
          How often?
          <select
            value={draft.targetPerWeek}
            onChange={(e) => change({ targetPerWeek: Number(e.target.value) })}
            className={FIELD}
          >
            {[7, 6, 5, 4, 3, 2, 1].map((days) => (
              <option key={days} value={days}>
                {describeHowOften(days)}
              </option>
            ))}
          </select>
        </label>
        <div className="grid grid-cols-2 gap-2.5">
          <label className="block space-y-1 text-xs">
            Daily amount (optional)
            <input
              type="text"
              inputMode="decimal"
              placeholder="e.g. 30"
              aria-invalid={hasInvalidTarget || undefined}
              value={targetText}
              onChange={(e) => setTargetText(e.target.value)}
              className={FIELD}
            />
          </label>
          <label className="block space-y-1 text-xs">
            Unit (optional)
            <input
              dir="auto"
              maxLength={32}
              placeholder="e.g. push-ups, pages"
              disabled={trimmedTarget === ""}
              value={trimmedTarget === "" ? "" : draft.unit}
              onChange={(e) => change({ unit: e.target.value })}
              className={`${FIELD} disabled:opacity-50`}
            />
          </label>
        </div>
        {hasInvalidTarget && (
          <p role="alert" className="text-xs text-danger">
            Daily amount must be at least 0.01 (up to 1,000,000).
          </p>
        )}
        {spaces.length > 1 && (
          <label className="block space-y-1 text-xs">
            Space
            <select
              value={draft.spaceId ?? spaces[0]?.id ?? ""}
              onChange={(e) => change({ spaceId: e.target.value })}
              className={FIELD}
            >
              {spaces.map((space) => (
                <option key={space.id} value={space.id}>
                  {space.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <ColorChoice value={draft.color} onChange={(color) => change({ color })} />
      </form>
      {save.isError && (
        <p role="alert" className="text-danger">
          {save.error.message}
        </p>
      )}
    </Dialog>
  );
}

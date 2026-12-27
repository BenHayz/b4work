import type { Habit, Space } from "@b4work/contracts";
import { describeHowOften } from "@b4work/contracts/habits";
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

export type HabitDraft = Pick<Habit, "title" | "targetPerWeek" | "spaceId" | "color">;

/** Makes a habit, or changes one. */
export function HabitDialog(props: {
  /** The one to change. */
  id?: string;
  start: HabitDraft;
  /** Where it can belong. Null stands for no Space. */
  spaces: ReadonlyArray<Space | null>;
  onClose: () => void;
}) {
  const { id, spaces, onClose } = props;
  const queryClient = useQueryClient();
  const offerUndo = useOfferUndo();
  const formId = useId();
  const [initial] = useState(props.start);
  const [draft, setDraft] = useState(initial);
  const isDirty =
    draft.title !== initial.title ||
    draft.targetPerWeek !== initial.targetPerWeek ||
    draft.spaceId !== initial.spaceId ||
    draft.color !== initial.color;
  const title = draft.title.trim();
  const hasSavedChange =
    title !== initial.title.trim() ||
    draft.targetPerWeek !== initial.targetPerWeek ||
    draft.spaceId !== initial.spaceId ||
    draft.color !== initial.color;
  const save = useMutation({
    mutationFn: async () => {
      const input = { ...draft, title };
      if (!id) {
        await api.createHabit(input);
        return null;
      }
      const batchId = createClientBatchId();
      await api.updateHabit(id, input, { batchId });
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
          disabled={!title || save.isPending}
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
        {spaces.length > 1 && (
          <label className="block space-y-1 text-xs">
            Space
            <select
              value={draft.spaceId ?? ""}
              onChange={(e) => change({ spaceId: e.target.value || null })}
              className={FIELD}
            >
              {spaces.map((space) => (
                <option key={space?.id ?? ""} value={space?.id ?? ""}>
                  {space?.name ?? "No Space"}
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

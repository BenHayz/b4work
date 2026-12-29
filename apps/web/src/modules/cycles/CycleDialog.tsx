import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { api } from "../../lib/api.ts";
import { invalidateUndoableQueries } from "../../lib/useItemMutations.ts";
import { PRIMARY_BUTTON } from "../../ui/buttonStyles.ts";
import { Dialog } from "../../ui/Dialog.tsx";
import { FIELD } from "../../ui/fieldStyles.ts";
import { LengthNotice } from "../../ui/LengthNotice.tsx";
import { CycleFields, isComplete } from "./CycleFields.tsx";
import type { CycleDraft } from "./nextCycle.ts";

const MAX_DESCRIPTION_LENGTH = 500;

/** Makes a cycle, or changes one. */
export function CycleDialog(props: {
  spaceId: string;
  /** The one to change. */
  id?: string;
  /** It is finished, and goes on when it gets a later end. */
  reopens?: boolean;
  paceHint?: string | null;
  start: CycleDraft;
  onSaved: (id: string) => void;
  onClose: () => void;
}) {
  const { spaceId, id, reopens, onClose } = props;
  const queryClient = useQueryClient();
  const formId = useId();
  const [initial] = useState(props.start);
  const [draft, setDraft] = useState(initial);
  const isDirty =
    draft.name !== initial.name ||
    draft.startDate !== initial.startDate ||
    draft.endDate !== initial.endDate ||
    draft.description !== initial.description;
  const descriptionLength = draft.description.trim().length;
  const isDescriptionTooLong = descriptionLength > MAX_DESCRIPTION_LENGTH;
  const canSubmit = isComplete(draft) && !isDescriptionTooLong;
  const save = useMutation({
    mutationFn: () => {
      const input = { ...draft, name: draft.name.trim(), description: draft.description.trim() };
      return id ? api.updateCycle(spaceId, id, input) : api.createCycle({ spaceId, ...input });
    },
    onSuccess: ({ cycle }) => {
      invalidateUndoableQueries(queryClient);
      props.onSaved(cycle.id);
      onClose();
    },
    meta: { showsOwnError: true },
  });

  return (
    <Dialog
      title={reopens ? "Reopen cycle" : id ? "Edit cycle" : "New cycle"}
      busy={save.isPending}
      dirty={isDirty}
      onClose={onClose}
      actions={
        <button
          type="submit"
          form={formId}
          disabled={!canSubmit || save.isPending}
          className={PRIMARY_BUTTON}
        >
          {reopens ? "Reopen" : id ? "Save" : "Add cycle"}
        </button>
      }
    >
      <form
        id={formId}
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (canSubmit && !save.isPending) save.mutate();
        }}
      >
        <CycleFields draft={draft} onChange={setDraft} />
        {!id && props.paceHint && <p className="text-xs text-ink-secondary">{props.paceHint}</p>}
        <label className="block space-y-1 text-xs">
          What is it for? (optional)
          <textarea
            dir="auto"
            rows={2}
            aria-invalid={isDescriptionTooLong || undefined}
            value={draft.description}
            onChange={(e) => setDraft({ ...draft, description: e.target.value })}
            className={FIELD}
          />
          <LengthNotice
            length={descriptionLength}
            max={MAX_DESCRIPTION_LENGTH}
            label="A description"
          />
        </label>
      </form>
      {save.isError && (
        <p role="alert" className="text-danger">
          {save.error.message}
        </p>
      )}
    </Dialog>
  );
}

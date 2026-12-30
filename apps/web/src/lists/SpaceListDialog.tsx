import type { SpaceList } from "@b4work/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { api } from "../lib/api.ts";
import { createClientBatchId } from "../lib/batchId.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { useOfferUndo } from "../lib/useUndoableChange.ts";
import { PRIMARY_BUTTON } from "../ui/buttonStyles.ts";
import { ColorChoice } from "../ui/ColorChoice.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { FIELD } from "../ui/fieldStyles.ts";

export interface SpaceListDialogProps {
  spaceId: string;
  spaceName: string;
  defaultColor?: string;
  /** Pass an existing list to edit it; omit to create a new one. */
  list?: Pick<SpaceList, "id" | "name" | "description" | "color" | "version">;
  onSaved?: (list: SpaceList) => void;
  onClose: () => void;
}

/** Creates or edits a List inside a Space. */
export function SpaceListDialog(props: SpaceListDialogProps) {
  const { spaceId, spaceName, list } = props;
  const isEditing = Boolean(list);
  const queryClient = useQueryClient();
  const offerUndo = useOfferUndo();
  const formId = useId();
  const nameId = useId();
  const descId = useId();

  const [name, setName] = useState(list?.name ?? "");
  const [description, setDescription] = useState(list?.description ?? "");
  const [color, setColor] = useState(list?.color ?? props.defaultColor ?? "#6366f1");

  const save = useMutation({
    mutationFn: async () => {
      const batchId = createClientBatchId();
      const trimmedName = name.trim();
      const trimmedDesc = description.trim();
      if (list) {
        const res = await api.updateList(
          list.id,
          {
            name: trimmedName,
            description: trimmedDesc,
            color,
            expectedVersion: list.version,
          },
          { batchId },
        );
        return { list: res.list, batchId };
      }
      const res = await api.createList(
        spaceId,
        {
          name: trimmedName,
          description: trimmedDesc,
          color,
        },
        { batchId },
      );
      return { list: res.list, batchId };
    },
    meta: { showsOwnError: true },
    onSuccess: async ({ list: saved, batchId }) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix }),
        queryClient.invalidateQueries({ queryKey: queryKeys.spaceListsPrefix }),
        queryClient.invalidateQueries({ queryKey: queryKeys.spaceOverviewPrefix }),
        queryClient.invalidateQueries({ queryKey: queryKeys.todayPrefix }),
      ]);
      offerUndo(
        isEditing ? `Updated list “${saved.name}”` : `Created list “${saved.name}”`,
        batchId,
      );
      props.onSaved?.(saved);
      props.onClose();
    },
  });

  return (
    <Dialog
      title={isEditing ? "Edit list" : `New list in ${spaceName}`}
      busy={save.isPending}
      onClose={props.onClose}
      actions={
        <button
          type="submit"
          form={formId}
          disabled={save.isPending || !name.trim()}
          className={PRIMARY_BUTTON}
        >
          {isEditing ? "Save" : "Create list"}
        </button>
      }
    >
      <form
        id={formId}
        onSubmit={(event) => {
          event.preventDefault();
          const trimmedName = name.trim();
          const trimmedDesc = description.trim();
          if (!trimmedName || save.isPending) return;
          if (
            list &&
            trimmedName === list.name &&
            trimmedDesc === list.description &&
            color === list.color
          ) {
            props.onClose();
            return;
          }
          save.mutate();
        }}
        className="space-y-4 text-xs text-ink-secondary"
      >
        <div className="space-y-1">
          <label htmlFor={nameId} className="block">
            Name
          </label>
          <input
            id={nameId}
            required
            dir="auto"
            maxLength={100}
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="e.g. Website launch"
            className={FIELD}
          />
        </div>

        <div className="space-y-1">
          <label htmlFor={descId} className="block">
            Description (optional)
          </label>
          <textarea
            id={descId}
            dir="auto"
            rows={3}
            maxLength={2000}
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            placeholder="What belongs in this list?"
            className={FIELD}
          />
        </div>

        <ColorChoice value={color} onChange={setColor} />
      </form>
      {save.error && (
        <p role="alert" className="text-xs text-danger">
          {save.error.message}
        </p>
      )}
    </Dialog>
  );
}

import type { Item, Label, Space } from "@b4work/contracts";
import { useId, useState } from "react";
import { api } from "../lib/api.ts";
import { useUndoableChange } from "../lib/useUndoableChange.ts";
import { Bidi } from "../ui/BidiText.tsx";
import { PRIMARY_BUTTON } from "../ui/buttonStyles.ts";
import { Dialog } from "../ui/Dialog.tsx";
import { FIELD } from "../ui/fieldStyles.ts";

const MOST_SUBTASKS = 25;

/** Saves an item, to start other items of its Space with. */
export function SaveTemplateDialog(props: {
  item: Item;
  subtasks: readonly Item[];
  space: Space;
  labels: readonly Label[];
  onClose: () => void;
}) {
  const { item, subtasks, space, labels, onClose } = props;
  const formId = useId();
  const change = useUndoableChange({ showsOwnError: true });
  const [name, setName] = useState(item.title.slice(0, 80));
  const canSave = name.trim() !== "" && !change.isPending;

  function save() {
    if (!canSave) return;
    change.mutate({
      run: async (options) => {
        const { template } = await api.createItemTemplate(
          {
            spaceId: space.id,
            name: name.trim(),
            title: item.title,
            description: item.description,
            priority: item.priority,
            // One of another Space can still be there, from before the item moved
            labelIds: item.labelIds.filter((id) =>
              labels.some(
                (label) =>
                  label.id === id && (label.spaceId === null || label.spaceId === space.id),
              ),
            ),
            subtasks: subtasks.slice(0, MOST_SUBTASKS).map(({ title }) => title),
          },
          options,
        );
        onClose();
        return `Saved the template "${template.name}"`;
      },
    });
  }

  return (
    <Dialog
      title="Save as a template"
      busy={change.isPending}
      onClose={onClose}
      actions={
        <button type="submit" form={formId} disabled={!canSave} className={PRIMARY_BUTTON}>
          Save
        </button>
      }
    >
      <p>
        New items in <Bidi>{space.name}</Bidi> can then start with the same title, notes, priority,
        labels and subtasks.
        {subtasks.length > MOST_SUBTASKS && ` Only the first ${MOST_SUBTASKS} subtasks fit in.`}
      </p>
      <form
        id={formId}
        onSubmit={(event) => {
          event.preventDefault();
          save();
        }}
      >
        <label className="block space-y-1 text-xs">
          Name
          <input
            required
            dir="auto"
            maxLength={80}
            value={name}
            onChange={(event) => setName(event.target.value)}
            className={FIELD}
          />
        </label>
      </form>
      {change.isError && (
        <p role="alert" className="text-danger">
          {change.error.message}
        </p>
      )}
    </Dialog>
  );
}

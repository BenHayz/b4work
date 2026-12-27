import type { Label } from "@b4work/contracts";
import { sanitizeLabelColor } from "@b4work/contracts/labels";
import { Plus } from "lucide-react";
import { useState } from "react";
import { api } from "../lib/api.ts";
import { pickLabelColor } from "../lib/labels.ts";
import { useUndoableChange } from "../lib/useUndoableChange.ts";
import { SettingsCard } from "../settings/SettingsCard.tsx";
import { ColorChoice } from "../ui/ColorChoice.tsx";
import { FormDialog } from "../ui/FormDialog.tsx";
import { SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { FIELD } from "../ui/fieldStyles.ts";
import { SettingsList } from "./SettingsList.tsx";
import type { SectionProps } from "./sections.ts";

/** What the items of a Space can be marked with. */
export function LabelsSection({ entry: { space }, labels }: SectionProps) {
  const change = useUndoableChange();
  const [open, setOpen] = useState<{ label?: Label } | null>(null);
  return (
    <SettingsCard
      title="Labels"
      description="They say what an item is about, whatever its status is. You can filter the items of a Space by them."
      action={
        <button type="button" onClick={() => setOpen({})} className={SECONDARY_BUTTON}>
          <Plus className="h-3.5 w-3.5" />
          Add label
        </button>
      }
    >
      {labels.length > 0 ? (
        <SettingsList
          rows={labels.map((label) => ({
            id: label.id,
            name: label.name,
            color: sanitizeLabelColor(label.color),
            detail: label.spaceId === null ? "In all Spaces" : undefined,
            onEdit: () => setOpen({ label }),
            onDelete: () =>
              change.mutate({
                run: async (options) => {
                  await api.deleteLabel(label.id, options);
                  return `Deleted the label “${label.name}”`;
                },
              }),
          }))}
        />
      ) : (
        <p className="text-xs text-ink-secondary">No labels yet.</p>
      )}
      {open && (
        <LabelDialog
          spaceId={space.id}
          label={open.label}
          newColor={pickLabelColor(labels)}
          onClose={() => setOpen(null)}
        />
      )}
    </SettingsCard>
  );
}

/** Adds a label, or changes one. */
function LabelDialog(props: {
  spaceId: string;
  label?: Label;
  /** What a new one starts with. */
  newColor: string;
  onClose: () => void;
}) {
  const { spaceId, label, onClose } = props;
  const change = useUndoableChange({ showsOwnError: true });
  const [name, setName] = useState(label?.name ?? "");
  const [color, setColor] = useState(label ? sanitizeLabelColor(label.color) : props.newColor);
  const [isEverywhere, setIsEverywhere] = useState(false);

  function save() {
    const input = { name: name.trim(), color };
    if (label && input.name === label.name && color === sanitizeLabelColor(label.color)) {
      onClose();
      return;
    }
    change.mutate({
      run: async (options) => {
        if (label) await api.updateLabel(label.id, input, options);
        else await api.createLabel({ spaceId: isEverywhere ? null : spaceId, ...input }, options);
        onClose();
        return `${label ? "Changed" : "Added"} the label “${input.name}”`;
      },
    });
  }

  return (
    <FormDialog
      title={label ? "Edit label" : "New label"}
      submitLabel={label ? "Save" : "Add label"}
      isComplete={name.trim() !== ""}
      change={change}
      onSubmit={save}
      onClose={onClose}
    >
      <label className="block space-y-1 text-xs">
        Name
        <input
          required
          maxLength={48}
          value={name}
          onChange={(event) => setName(event.target.value)}
          className={FIELD}
        />
      </label>
      <ColorChoice value={color} onChange={setColor} />
      {label?.spaceId === null && (
        <p className="text-xs">This label is in all Spaces, and changes in all of them.</p>
      )}
      {!label && (
        <label className="flex w-fit cursor-pointer items-center gap-2 text-xs">
          <input
            type="checkbox"
            checked={isEverywhere}
            onChange={(event) => setIsEverywhere(event.target.checked)}
            className="h-3.5 w-3.5 accent-accent"
          />
          For all Spaces
        </label>
      )}
    </FormDialog>
  );
}

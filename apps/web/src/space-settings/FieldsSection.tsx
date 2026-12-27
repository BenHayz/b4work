import type { FieldDefinition, FieldType } from "@b4work/contracts";
import { Plus } from "lucide-react";
import { useState } from "react";
import { api } from "../lib/api.ts";
import { useUndoableChange } from "../lib/useUndoableChange.ts";
import { SettingsCard } from "../settings/SettingsCard.tsx";
import { SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { FieldDialog } from "./FieldDialog.tsx";
import { RequestsCard } from "./RequestsCard.tsx";
import { SettingsList } from "./SettingsList.tsx";
import { FIELD_TYPES } from "./fieldTypes.ts";
import type { SectionProps } from "./sections.ts";

const nameOfType = (type: FieldType) => FIELD_TYPES.find((each) => each.type === type)?.name;

/** What the items of a Space have besides the usual things. */
export function FieldsSection({ entry }: SectionProps) {
  const { space, fieldDefinitions } = entry;
  const change = useUndoableChange();
  const [open, setOpen] = useState<{ field?: FieldDefinition } | null>(null);
  return (
    <>
      <SettingsCard
        title="Custom fields"
        description="Your own details on the items of this Space, such as a cost, a size or a link. They show when you open an item, and as columns of the table."
        action={
          <button type="button" onClick={() => setOpen({})} className={SECONDARY_BUTTON}>
            <Plus className="h-3.5 w-3.5" />
            Add field
          </button>
        }
      >
        {fieldDefinitions.length > 0 ? (
          <SettingsList
            rows={fieldDefinitions.map((field) => ({
              id: field.id,
              name: field.label,
              detail: [nameOfType(field.type), field.options.join(", ")].filter(Boolean).join(": "),
              onEdit: () => setOpen({ field }),
              onMove: (position) =>
                change.mutate({
                  topic: `fields:${space.id}:position`,
                  run: async (options) => {
                    await api.updateFieldDefinition(space.id, field.id, { position }, options);
                    return `Moved “${field.label}”`;
                  },
                }),
              onDelete: () =>
                change.mutate({
                  run: async (options) => {
                    await api.deleteFieldDefinition(space.id, field.id, options);
                    return `Deleted the field “${field.label}”`;
                  },
                }),
            }))}
          />
        ) : (
          <p className="text-xs text-ink-secondary">No fields yet.</p>
        )}
        {open && (
          <FieldDialog
            spaceId={space.id}
            field={open.field}
            existingFields={fieldDefinitions}
            onClose={() => setOpen(null)}
          />
        )}
      </SettingsCard>
      <RequestsCard space={space} fields={fieldDefinitions} />
    </>
  );
}

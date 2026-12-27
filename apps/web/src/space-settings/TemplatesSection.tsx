import type { SpaceItemTemplate } from "@b4work/contracts";
import { countOf } from "@b4work/contracts/words";
import { Plus } from "lucide-react";
import { useState } from "react";
import { api } from "../lib/api.ts";
import { readItemTemplates } from "../lib/itemTemplates.ts";
import { useUndoableChange } from "../lib/useUndoableChange.ts";
import { SettingsCard } from "../settings/SettingsCard.tsx";
import { SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { SettingsList } from "./SettingsList.tsx";
import { TemplateDialog } from "./TemplateDialog.tsx";
import type { SectionProps } from "./sections.ts";

/** What new items of a Space can start with. */
export function TemplatesSection({ entry: { space }, labels }: SectionProps) {
  const templates = readItemTemplates(space);
  const change = useUndoableChange();
  const [open, setOpen] = useState<{ template?: SpaceItemTemplate } | null>(null);
  return (
    <SettingsCard
      title="Templates"
      description="For items that come up again and again, with the same notes and subtasks. Pick one next to the field where you add an item to this Space."
      action={
        <button type="button" onClick={() => setOpen({})} className={SECONDARY_BUTTON}>
          <Plus className="h-3.5 w-3.5" />
          Add template
        </button>
      }
    >
      {templates.length > 0 ? (
        <SettingsList
          rows={templates.map((template) => ({
            id: template.id,
            name: template.name,
            detail: [
              template.title === template.name ? "" : template.title,
              template.subtasks.length > 0 ? countOf(template.subtasks.length, "subtask") : "",
            ]
              .filter(Boolean)
              .join(" · "),
            onEdit: () => setOpen({ template }),
            onDelete: () =>
              change.mutate({
                run: async (options) => {
                  await api.deleteItemTemplate(space.id, template.id, options);
                  return `Deleted the template “${template.name}”`;
                },
              }),
          }))}
        />
      ) : (
        <p className="text-xs text-ink-secondary">
          No templates yet. You can also save one from the menu of an item that you have open.
        </p>
      )}
      {open && (
        <TemplateDialog
          spaceId={space.id}
          labels={labels}
          template={open.template}
          onClose={() => setOpen(null)}
        />
      )}
    </SettingsCard>
  );
}

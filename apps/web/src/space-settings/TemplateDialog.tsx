import type { ItemPriority, Label, SpaceItemTemplate } from "@b4work/contracts";
import { sanitizeLabelColor } from "@b4work/contracts/labels";
import { useState } from "react";
import { api } from "../lib/api.ts";
import { isDuplicateGlobalLabel } from "../lib/labels.ts";
import { PRIORITIES } from "../lib/priority.ts";
import { useUndoableChange } from "../lib/useUndoableChange.ts";
import { Bidi } from "../ui/BidiText.tsx";
import { FormDialog } from "../ui/FormDialog.tsx";
import { FIELD } from "../ui/fieldStyles.ts";
import { LengthNotice } from "../ui/LengthNotice.tsx";
import { checkLines, readLines } from "./lines.ts";

const MAX_DESCRIPTION_LENGTH = 20_000;

interface Draft {
  name: string;
  title: string;
  description: string;
  priority: ItemPriority;
  labelIds: string[];
  /** One per line. */
  subtasks: string;
}

/** Adds a template, or changes one. */
export function TemplateDialog(props: {
  spaceId: string;
  /** Those that its items can have. */
  labels: readonly Label[];
  template?: SpaceItemTemplate;
  onClose: () => void;
}) {
  const { spaceId, labels, template, onClose } = props;
  const change = useUndoableChange({ showsOwnError: true });
  const [initial] = useState<Draft>(() => ({
    name: template?.name ?? "",
    title: template?.title ?? "",
    description: template?.description ?? "",
    priority: template?.priority ?? "none",
    // One can have been deleted since
    labelIds: labels.map(({ id }) => id).filter((id) => template?.labelIds.includes(id)),
    subtasks: template?.subtasks.join("\n") ?? "",
  }));
  const [draft, setDraft] = useState<Draft>(initial);
  const edit = (patch: Partial<Draft>) => setDraft((before) => ({ ...before, ...patch }));
  const isDirty =
    draft.name !== initial.name ||
    draft.title !== initial.title ||
    draft.description !== initial.description ||
    draft.priority !== initial.priority ||
    draft.subtasks !== initial.subtasks ||
    draft.labelIds.length !== initial.labelIds.length ||
    draft.labelIds.some((id) => !initial.labelIds.includes(id));
  const subtasks = readLines(draft.subtasks);
  const problem = checkLines(subtasks, { most: 25, longest: 240 });
  const descriptionLength = draft.description.length;
  const isDescriptionTooLong = descriptionLength > MAX_DESCRIPTION_LENGTH;

  function save() {
    const input = { ...draft, name: draft.name.trim(), title: draft.title.trim(), subtasks };
    if (template && JSON.stringify({ ...template, ...input }) === JSON.stringify(template)) {
      onClose();
      return;
    }
    change.mutate({
      run: async (options) => {
        if (template) {
          await api.updateItemTemplate({ spaceId, templateId: template.id, ...input }, options);
        } else await api.createItemTemplate({ spaceId, ...input }, options);
        onClose();
        return `${template ? "Changed" : "Added"} the template “${input.name}”`;
      },
    });
  }

  return (
    <FormDialog
      title={template ? "Edit template" : "New template"}
      submitLabel={template ? "Save" : "Add template"}
      wide
      dirty={isDirty}
      isComplete={
        draft.name.trim() !== "" && draft.title.trim() !== "" && !isDescriptionTooLong && !problem
      }
      change={change}
      onSubmit={save}
      onClose={onClose}
    >
      <label className="block space-y-1 text-xs">
        Name of the template
        <input
          required
          dir="auto"
          maxLength={80}
          value={draft.name}
          onChange={(event) => edit({ name: event.target.value })}
          className={FIELD}
        />
      </label>
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_10rem]">
        <label className="block space-y-1 text-xs">
          Title of its items
          <input
            required
            dir="auto"
            maxLength={240}
            value={draft.title}
            onChange={(event) => edit({ title: event.target.value })}
            className={FIELD}
          />
        </label>
        <label className="block space-y-1 text-xs">
          Priority
          <select
            value={draft.priority}
            onChange={(event) => edit({ priority: event.target.value as ItemPriority })}
            className={FIELD}
          >
            {PRIORITIES.map(({ value, label }) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <label className="block space-y-1 text-xs">
        Notes
        <textarea
          dir="auto"
          rows={4}
          aria-invalid={isDescriptionTooLong || undefined}
          value={draft.description}
          onChange={(event) => edit({ description: event.target.value })}
          className={FIELD}
        />
        <LengthNotice length={descriptionLength} max={MAX_DESCRIPTION_LENGTH} label="Notes" />
      </label>
      <label className="block space-y-1 text-xs">
        Subtasks, one per line
        <textarea
          dir="auto"
          rows={4}
          value={draft.subtasks}
          onChange={(event) => edit({ subtasks: event.target.value })}
          className={FIELD}
        />
      </label>
      {problem && <p className="text-xs text-danger">{problem}</p>}
      {labels.length > 0 && (
        <fieldset className="space-y-1.5 text-xs">
          <legend>Labels</legend>
          <div className="flex flex-wrap gap-x-4 gap-y-2">
            {labels.map((label) => (
              <label key={label.id} className="flex min-w-0 cursor-pointer items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={draft.labelIds.includes(label.id)}
                  onChange={(event) =>
                    edit({
                      labelIds: event.target.checked
                        ? [...draft.labelIds, label.id]
                        : draft.labelIds.filter((other) => other !== label.id),
                    })
                  }
                  className="h-3.5 w-3.5 accent-accent"
                />
                <span
                  className="h-2 w-2 shrink-0 rounded-full"
                  style={{ backgroundColor: sanitizeLabelColor(label.color) }}
                />
                <span className="min-w-0 break-words text-ink-primary">
                  <Bidi className="b4-bidi">{label.name}</Bidi>
                  {isDuplicateGlobalLabel(label, labels) && (
                    <span className="ml-1 text-ink-secondary">(In all Spaces)</span>
                  )}
                </span>
              </label>
            ))}
          </div>
        </fieldset>
      )}
    </FormDialog>
  );
}

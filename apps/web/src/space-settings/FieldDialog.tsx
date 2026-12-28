import type { DeletedFieldDefinitionSummary, FieldDefinition, FieldType } from "@b4work/contracts";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../lib/api.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { useUndoableChange } from "../lib/useUndoableChange.ts";
import { BidiSentence } from "../ui/BidiText.tsx";
import { FormDialog } from "../ui/FormDialog.tsx";
import { FIELD } from "../ui/fieldStyles.ts";
import { FIELD_TYPES } from "./fieldTypes.ts";
import { checkLines, readLines } from "./lines.ts";

function asFieldKind(type: FieldType): string {
  if (type === "rating") return "as Stars";
  const label = FIELD_TYPES.find((each) => each.type === type)?.name ?? type;
  return `as a ${label}`;
}

function describeDeletedFieldMatch(
  name: string,
  type: FieldType,
  deletedFields: readonly DeletedFieldDefinitionSummary[],
  activeFields: readonly FieldDefinition[],
): string | null {
  const trimmed = name.trim();
  if (!trimmed) return null;
  const wanted = trimmed.toLowerCase();
  if (activeFields.some((each) => each.label.trim().toLowerCase() === wanted)) return null;
  const matches = deletedFields.filter(
    (each) => each.label.trim().toLowerCase() === wanted && each.itemCount > 0,
  );
  if (matches.length === 0) return null;

  const sameKind = matches.find((each) => each.type === type);
  if (sameKind) {
    const count = sameKind.itemCount;
    return count === 1
      ? `1 item still has a value for “${sameKind.label}”. It comes back.`
      : `${count} items still have a value for “${sameKind.label}”. They come back.`;
  }

  const otherKind = matches[0];
  if (!otherKind) return null;
  const count = otherKind.itemCount;
  const kind = asFieldKind(otherKind.type);
  return count === 1
    ? `1 item still has a value for “${otherKind.label}” ${kind}. It won't come back under this field.`
    : `${count} items still have a value for “${otherKind.label}” ${kind}. They won't come back under this field.`;
}

/** Adds a custom field, or changes one. */
export function FieldDialog(props: {
  spaceId: string;
  field?: FieldDefinition;
  existingFields?: readonly FieldDefinition[];
  onClose: () => void;
}) {
  const { spaceId, field, existingFields = [], onClose } = props;
  const change = useUndoableChange({ showsOwnError: true });
  const [initial] = useState(() => ({
    name: field?.label ?? "",
    type: field?.type ?? ("text" as FieldType),
    choices: field?.options.join("\n") ?? "",
  }));
  const [name, setName] = useState(initial.name);
  const [type, setType] = useState<FieldType>(initial.type);
  const [choices, setChoices] = useState(initial.choices);
  const isDirty = name !== initial.name || type !== initial.type || choices !== initial.choices;
  const options = type === "select" ? [...new Set(readLines(choices))] : [];
  const problem = checkLines(options, { most: 50, longest: 60 });
  const deletedFieldsQuery = useQuery({
    queryKey: queryKeys.spaceDeletedFields(spaceId),
    queryFn: () => api.listDeletedFieldDefinitions(spaceId),
    enabled: !field,
    staleTime: 0,
  });
  const deletedNotice = !field
    ? describeDeletedFieldMatch(
        name,
        type,
        deletedFieldsQuery.data?.deletedFields ?? [],
        existingFields,
      )
    : null;

  function save() {
    const label = name.trim();
    if (field && label === field.label && options.join("\n") === field.options.join("\n")) {
      onClose();
      return;
    }
    change.mutate({
      run: async (batch) => {
        if (field) await api.updateFieldDefinition(spaceId, field.id, { label, options }, batch);
        else await api.createFieldDefinition({ spaceId, label, type, options }, batch);
        onClose();
        return `${field ? "Changed" : "Added"} the field “${label}”`;
      },
    });
  }

  return (
    <FormDialog
      title={field ? "Edit field" : "New field"}
      submitLabel={field ? "Save" : "Add field"}
      dirty={isDirty}
      isComplete={name.trim() !== "" && !problem && (type !== "select" || options.length > 0)}
      change={change}
      onSubmit={save}
      onClose={onClose}
    >
      <label className="block space-y-1 text-xs">
        Name
        <input
          required
          dir="auto"
          maxLength={60}
          value={name}
          onChange={(event) => setName(event.target.value)}
          className={FIELD}
        />
      </label>
      <div className="space-y-1 text-xs">
        <label className="block space-y-1">
          What it holds
          <select
            disabled={field !== undefined}
            value={type}
            onChange={(event) => setType(event.target.value as FieldType)}
            className={FIELD}
          >
            {FIELD_TYPES.map((each) => (
              <option key={each.type} value={each.type}>
                {each.name}
              </option>
            ))}
          </select>
        </label>
        {field && <p>This stays as it is, so that the items can keep what they have.</p>}
        {deletedNotice && (
          <p className="text-ink-secondary">
            <BidiSentence text={deletedNotice} />
          </p>
        )}
      </div>
      {type === "select" && (
        <label className="block space-y-1 text-xs">
          Choices, one per line
          <textarea
            dir="auto"
            rows={5}
            value={choices}
            onChange={(event) => setChoices(event.target.value)}
            className={FIELD}
          />
        </label>
      )}
      {problem && <p className="text-xs text-danger">{problem}</p>}
      {field?.type === "select" && (
        <p className="text-xs">
          Items keep what they have, also when you rename or remove their choice here.
        </p>
      )}
    </FormDialog>
  );
}

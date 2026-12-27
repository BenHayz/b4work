import type { Status, StatusGroup } from "@b4work/contracts";
import { STATUS_KINDS, statusKind } from "@b4work/contracts/statuses";
import { useId, useState } from "react";
import { api } from "../lib/api.ts";
import { useUndoableChange } from "../lib/useUndoableChange.ts";
import { ColorChoice } from "../ui/ColorChoice.tsx";
import { FormDialog } from "../ui/FormDialog.tsx";
import { FIELD } from "../ui/fieldStyles.ts";

/** Adds a status, or changes one. */
export function StatusDialog(props: { spaceId: string; status?: Status; onClose: () => void }) {
  const { spaceId, status, onClose } = props;
  const aboutId = useId();
  const change = useUndoableChange({ showsOwnError: true });
  const [name, setName] = useState(status?.name ?? "");
  const [group, setGroup] = useState<StatusGroup>(status?.group ?? "in_progress");
  // A status has the color of its kind until someone picks another one
  const [picked, setPicked] = useState(
    status && status.color !== statusKind(status.group).color ? status.color : null,
  );
  const color = picked ?? statusKind(group).color;

  function save() {
    const input = { name: name.trim(), group, color };
    if (status && input.name === status.name && group === status.group && color === status.color) {
      onClose();
      return;
    }
    change.mutate({
      run: async (options) => {
        if (status) await api.updateStatus(spaceId, status.id, input, options);
        else await api.createStatus({ spaceId, ...input }, options);
        onClose();
        return `${status ? "Changed" : "Added"} the status “${input.name}”`;
      },
    });
  }

  return (
    <FormDialog
      title={status ? "Edit status" : "New status"}
      submitLabel={status ? "Save" : "Add status"}
      isComplete={name.trim() !== ""}
      change={change}
      onSubmit={save}
      onClose={onClose}
    >
      <label className="block space-y-1 text-xs">
        Name
        <input
          required
          dir="auto"
          maxLength={48}
          value={name}
          onChange={(event) => setName(event.target.value)}
          className={FIELD}
        />
      </label>
      <div className="space-y-1 text-xs">
        <label className="block space-y-1">
          Kind
          <select
            aria-describedby={aboutId}
            value={group}
            onChange={(event) => setGroup(event.target.value as StatusGroup)}
            className={FIELD}
          >
            {STATUS_KINDS.map((kind) => (
              <option key={kind.group} value={kind.group}>
                {kind.name}
              </option>
            ))}
          </select>
        </label>
        <p id={aboutId}>{statusKind(group).about}</p>
      </div>
      <ColorChoice value={color} onChange={setPicked} />
    </FormDialog>
  );
}

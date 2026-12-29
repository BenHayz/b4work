import type { Status, UpdateStatusInput } from "@b4work/contracts";
import { isOpenGroup, statusKind } from "@b4work/contracts/statuses";
import { Archive, CirclePlay, Plus } from "lucide-react";
import { useState } from "react";
import { api } from "../lib/api.ts";
import { useUndoableChange } from "../lib/useUndoableChange.ts";
import { ArchiveDoneDialog } from "../modules/board/ArchiveDoneDialog.tsx";
import { SettingsCard } from "../settings/SettingsCard.tsx";
import { SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { DeleteStatusDialog } from "./DeleteStatusDialog.tsx";
import { SettingsList } from "./SettingsList.tsx";
import { StatusDialog } from "./StatusDialog.tsx";
import type { SectionProps } from "./sections.ts";

/** What there is to know about a status besides its name. */
function describeStatus({ name, group, isDefault }: Status): string {
  const kind = statusKind(group).name;
  const letters = (text: string) => text.toLowerCase().replaceAll(/[\s-]/g, "");
  return [letters(kind) === letters(name) ? "" : kind, isDefault ? "New items start here" : ""]
    .filter(Boolean)
    .join(" · ");
}

/** The steps that the items of a Space go through. */
export function StatusesSection({ entry }: SectionProps) {
  const { space, statuses } = entry;
  const change = useUndoableChange();
  const [open, setOpen] = useState<{
    dialog: "edit" | "delete" | "archive";
    status?: Status;
  } | null>(null);
  const close = () => setOpen(null);

  const update = (status: Status, patch: UpdateStatusInput, message: string) =>
    change.mutate({
      topic: `statuses:${space.id}:${Object.keys(patch).join()}`,
      run: async (options) => {
        await api.updateStatus(space.id, status.id, patch, options);
        return message;
      },
    });

  return (
    <SettingsCard
      title="Statuses"
      description="The steps that an item goes through. They are also the columns of the board, in the same order."
      action={
        <button
          type="button"
          onClick={() => setOpen({ dialog: "edit" })}
          className={SECONDARY_BUTTON}
        >
          <Plus className="h-3.5 w-3.5" />
          Add status
        </button>
      }
    >
      <SettingsList
        rows={statuses.map((status) => ({
          id: status.id,
          name: status.name,
          color: status.color,
          detail: describeStatus(status),
          actions:
            isOpenGroup(status.group) && !status.isDefault
              ? [
                  {
                    label: "Start new items here",
                    icon: CirclePlay,
                    onSelect: () =>
                      update(status, { isDefault: true }, `New items start with “${status.name}”`),
                  },
                ]
              : status.group === "done"
                ? [
                    {
                      label: "Archive what is done…",
                      icon: Archive,
                      onSelect: () => setOpen({ dialog: "archive", status }),
                    },
                  ]
                : [],
          onEdit: () => setOpen({ dialog: "edit", status }),
          onMove: (position) => update(status, { position }, `Moved “${status.name}”`),
          onDelete: () => setOpen({ dialog: "delete", status }),
          asksToDelete: true,
        }))}
      />
      {open?.dialog === "edit" && (
        <StatusDialog spaceId={space.id} status={open.status} onClose={close} />
      )}
      {open?.dialog === "delete" && open.status && (
        <DeleteStatusDialog entry={entry} status={open.status} onClose={close} />
      )}
      {open?.dialog === "archive" && open.status && (
        <ArchiveDoneDialog entry={entry} status={open.status} onClose={close} />
      )}
    </SettingsCard>
  );
}

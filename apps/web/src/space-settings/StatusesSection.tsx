import type { Status, UpdateStatusInput } from "@b4work/contracts";
import { isOpenGroup, statusKind, usesSpaceStatusesForSubtasks } from "@b4work/contracts/statuses";
import { Archive, CirclePlay, Plus } from "lucide-react";
import { useState } from "react";
import { api } from "../lib/api.ts";
import { useSaveSpace } from "../lib/useSaveSpace.ts";
import { useUndoableChange } from "../lib/useUndoableChange.ts";
import { ArchiveDoneDialog } from "../modules/board/ArchiveDoneDialog.tsx";
import { SettingsCard } from "../settings/SettingsCard.tsx";
import { SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { Switch } from "../ui/Switch.tsx";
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
  const { save: saveSpace, isPending: isSavingSpace } = useSaveSpace(space);
  const fullSubtaskStatuses = usesSpaceStatusesForSubtasks(space);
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
      <div className="mt-4 flex items-start justify-between gap-4 border-t border-border-subtle pt-4">
        <div className="min-w-0 space-y-0.5">
          <p className="text-xs font-medium text-ink-primary">
            Nested items use this Space's statuses
          </p>
          <p className="text-xs text-ink-secondary">
            By default, nested items use simple steps (To do, In progress, Done, Canceled). Turn
            this on so items at every level use the statuses above and show all custom fields.
          </p>
        </div>
        <Switch
          label="Nested items use this Space's statuses"
          checked={fullSubtaskStatuses}
          disabled={isSavingSpace}
          onChange={(next) => {
            saveSpace(
              { settings: { subtaskStatuses: next ? "space" : "plain" } },
              next
                ? "Nested items now use this Space's statuses"
                : "Nested items now use simple steps",
            ).catch(() => {});
          }}
        />
      </div>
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

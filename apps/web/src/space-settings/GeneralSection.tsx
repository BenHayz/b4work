import type { Space } from "@b4work/contracts";
import { formatDuration } from "@b4work/contracts/date";
import { countOf } from "@b4work/contracts/words";
import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { api } from "../lib/api.ts";
import { formatHumanDateKey, getLocalDateKey } from "../lib/date.ts";
import { formatExternalLinkedPagesWarning } from "../lib/moveToast.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { useSaveSpace } from "../lib/useSaveSpace.ts";
import { useUndoableChange } from "../lib/useUndoableChange.ts";
import { SettingsCard } from "../settings/SettingsCard.tsx";
import { BidiSentence } from "../ui/BidiText.tsx";
import { SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { ColorChoice } from "../ui/ColorChoice.tsx";
import { FormDialog } from "../ui/FormDialog.tsx";
import { SavedInput } from "../ui/SavedInput.tsx";
import { ProjectFolder } from "./ProjectFolder.tsx";
import type { SectionProps } from "./sections.ts";

/** What a Space is called, what it is about, and the way to archive or get rid of it. */
export function GeneralSection({ entry: { space }, onDeleted }: SectionProps) {
  const id = useId();
  const { save, isPending: isSaving } = useSaveSpace(space);
  const [isDeleting, setIsDeleting] = useState(false);
  const archivedDay = space.archivedAt
    ? formatHumanDateKey(getLocalDateKey(new Date(space.archivedAt)))
    : null;

  async function archiveSpace(): Promise<void> {
    await save({ archivedAt: new Date().toISOString() }, `Archived the Space “${space.name}”`);
    onDeleted();
  }
  return (
    <>
      <SettingsCard title="About this Space">
        <div className="space-y-3 text-xs text-ink-secondary">
          <div className="space-y-1">
            <label htmlFor={`${id}-name`} className="block">
              Name
            </label>
            <SavedInput
              framed
              id={`${id}-name`}
              maxLength={80}
              value={space.name}
              // A Space can't do without one, so the old one comes back
              onSave={async (name) => {
                if (name) await save({ name }, `Renamed the Space to “${name}”`);
              }}
            />
          </div>
          <div className="space-y-1">
            <label htmlFor={`${id}-description`} className="block">
              Description
            </label>
            <SavedInput
              framed
              wraps
              id={`${id}-description`}
              limit={500}
              limitLabel="A description"
              placeholder="What is it about?"
              value={space.description}
              onSave={(description) =>
                save({ description }, `Changed the description of “${space.name}”`)
              }
            />
          </div>
          <ColorChoice
            value={space.color}
            onChange={(color) => {
              // Every failed change already shows a message
              save({ color }, `Changed the color of “${space.name}”`).catch(() => {});
            }}
          />
        </div>
      </SettingsCard>
      <ProjectFolder space={space} />
      {space.archivedAt === null ? (
        <SettingsCard
          title="Archive this Space"
          description="Take it out of the sidebar and Space pickers while keeping its completed items, focus time, and pages in Metrics, Weekly review, and search."
          action={
            <button
              type="button"
              disabled={isSaving}
              onClick={() => {
                archiveSpace().catch(() => {});
              }}
              className={SECONDARY_BUTTON}
            >
              Archive
            </button>
          }
        />
      ) : (
        <SettingsCard
          title="This Space is archived"
          description={`Archived${archivedDay ? ` on ${archivedDay}` : ""}. It is hidden from the sidebar and Space pickers while its completed work and pages stay in Metrics and search.`}
          action={
            <button
              type="button"
              disabled={isSaving}
              onClick={() => {
                save({ archivedAt: null }, `Unarchived the Space “${space.name}”`).catch(() => {});
              }}
              className={SECONDARY_BUTTON}
            >
              Unarchive
            </button>
          }
        />
      )}
      <SettingsCard
        title="Delete this Space"
        description="Moves it to the trash along with its items, pages, habits, and cycles, and removes its finished work from Metrics, Weekly review, and search. Archive it instead to keep its history."
        action={
          <button type="button" onClick={() => setIsDeleting(true)} className={SECONDARY_BUTTON}>
            Delete...
          </button>
        }
      />
      {isDeleting && (
        <DeleteSpaceDialog
          space={space}
          onArchive={
            space.archivedAt === null
              ? () => {
                  setIsDeleting(false);
                  archiveSpace().catch(() => {});
                }
              : undefined
          }
          onDeleted={onDeleted}
          onClose={() => setIsDeleting(false)}
        />
      )}
    </>
  );
}

function DeleteSpaceDialog(props: {
  space: Space;
  onArchive?: () => void;
  onDeleted: () => void;
  onClose: () => void;
}) {
  const { space } = props;
  const change = useUndoableChange({ showsOwnError: true });
  const deleteInfo = useQuery({
    queryKey: queryKeys.spaceDeleteInfo(space.id),
    queryFn: () => api.getSpaceDeleteInfo(space.id),
    staleTime: 0,
  });
  const externalLinkedPages = deleteInfo.data?.externalLinkedPages ?? [];
  const completedCount = deleteInfo.data?.completedItemsCount ?? 0;
  const focusMinutes = deleteInfo.data?.focusMinutes ?? 0;
  const historyBits = [
    completedCount > 0 ? countOf(completedCount, "completed item") : null,
    focusMinutes > 0 ? `${formatDuration(focusMinutes)} of focus time` : null,
  ].filter(Boolean);
  return (
    <FormDialog
      title={`Delete “${space.name}”?`}
      submitLabel="Delete"
      isComplete
      change={change}
      onClose={props.onClose}
      onSubmit={() =>
        change.mutate({
          run: async (options) => {
            await api.deleteSpace(space.id, options);
            props.onDeleted();
            return `Deleted the Space “${space.name}”`;
          },
        })
      }
    >
      <p>
        Its items, pages, habits, and cycles move to the trash, and{" "}
        {historyBits.length > 0 ? historyBits.join(" and ") : "its finished work and focus time"}{" "}
        will no longer appear in Metrics, Weekly review, or search. You can undo this right away, or
        restore the Space from the trash later.
      </p>
      {props.onArchive && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border-subtle bg-surface-base px-3 py-2 text-xs text-ink-secondary">
          <span>Want to tidy the sidebar and keep your history?</span>
          <button type="button" onClick={props.onArchive} className={SECONDARY_BUTTON}>
            Archive instead
          </button>
        </div>
      )}
      {externalLinkedPages.length > 0 && (
        <div
          role="note"
          className="space-y-1 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-ink-primary"
        >
          {externalLinkedPages.map((group) => (
            <p key={group.spaceId ?? "__no_space__"}>
              <BidiSentence text={formatExternalLinkedPagesWarning(group)} />
            </p>
          ))}
        </div>
      )}
    </FormDialog>
  );
}

import { isProjectSpace, readSpaceTargetDate } from "@b4work/contracts/projects";
import { useId, useState } from "react";
import { formatHumanDateKey, getLocalDateKey } from "../lib/date.ts";
import { useSaveSpace } from "../lib/useSaveSpace.ts";
import { SettingsCard } from "../settings/SettingsCard.tsx";
import { QUIET_BUTTON, SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { ColorChoice } from "../ui/ColorChoice.tsx";
import { DateField } from "../ui/DateField.tsx";
import { FIELD } from "../ui/fieldStyles.ts";
import { SavedInput } from "../ui/SavedInput.tsx";
import { DeleteSpaceDialog } from "./DeleteSpaceDialog.tsx";
import { ProjectFolder } from "./ProjectFolder.tsx";
import type { SectionProps } from "./sections.ts";

/** What a Space is called, what it is about, and the way to archive or get rid of it. */
export function GeneralSection({ entry: { space }, onDeleted }: SectionProps) {
  const id = useId();
  const { save, isPending: isSaving } = useSaveSpace(space);
  const [isDeleting, setIsDeleting] = useState(false);
  const targetDate = readSpaceTargetDate(space.settings);
  const showTargetDate = isProjectSpace(space) || targetDate !== null;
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
          {showTargetDate && (
            <div className="space-y-1">
              <label htmlFor={`${id}-target-date`} className="block">
                Done by
              </label>
              <div className="flex flex-wrap items-center gap-2">
                <div className="w-48 max-w-full">
                  <DateField
                    id={`${id}-target-date`}
                    value={targetDate ?? ""}
                    onCommit={(nextDate) => {
                      const label = nextDate
                        ? `Set target date of “${space.name}” to ${formatHumanDateKey(nextDate)}`
                        : `Cleared target date of “${space.name}”`;
                      save({ settings: { targetDate: nextDate } }, label).catch(() => {});
                    }}
                    className={FIELD}
                  />
                </div>
                {targetDate && (
                  <button
                    type="button"
                    onClick={() => {
                      save(
                        { settings: { targetDate: null } },
                        `Cleared target date of “${space.name}”`,
                      ).catch(() => {});
                    }}
                    className={QUIET_BUTTON}
                  >
                    Clear
                  </button>
                )}
              </div>
              <p className="text-ink-muted">
                Optional. Shows on this project's Overview, in the calendar, and on Today in the
                last week before it.
              </p>
            </div>
          )}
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
      {!space.archivedAt ? (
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
            !space.archivedAt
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

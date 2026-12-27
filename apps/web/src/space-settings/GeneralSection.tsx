import type { Space } from "@b4work/contracts";
import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { api } from "../lib/api.ts";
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

/** What a Space is called, what it is about, and the way to get rid of it. */
export function GeneralSection({ entry: { space }, onDeleted }: SectionProps) {
  const id = useId();
  const { save } = useSaveSpace(space);
  const [isDeleting, setIsDeleting] = useState(false);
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
      <SettingsCard
        title="Delete this Space"
        description="Everything in it goes along. You can restore it from the trash."
        action={
          <button type="button" onClick={() => setIsDeleting(true)} className={SECONDARY_BUTTON}>
            Delete...
          </button>
        }
      />
      {isDeleting && (
        <DeleteSpaceDialog
          space={space}
          onDeleted={onDeleted}
          onClose={() => setIsDeleting(false)}
        />
      )}
    </>
  );
}

function DeleteSpaceDialog(props: { space: Space; onDeleted: () => void; onClose: () => void }) {
  const { space } = props;
  const change = useUndoableChange({ showsOwnError: true });
  const deleteInfo = useQuery({
    queryKey: queryKeys.spaceDeleteInfo(space.id),
    queryFn: () => api.getSpaceDeleteInfo(space.id),
    staleTime: 0,
  });
  const externalLinkedPages = deleteInfo.data?.externalLinkedPages ?? [];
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
        Its items, pages, habits and cycles go along. You can undo this right away, and restore the
        Space from the trash later.
      </p>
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

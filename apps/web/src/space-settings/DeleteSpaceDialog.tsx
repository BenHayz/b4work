import type { Space } from "@b4work/contracts";
import { formatDuration } from "@b4work/contracts/date";
import { countOf } from "@b4work/contracts/words";
import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api.ts";
import { formatExternalLinkedPagesWarning } from "../lib/moveToast.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { useUndoableChange } from "../lib/useUndoableChange.ts";
import { BidiSentence } from "../ui/BidiText.tsx";
import { SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { FormDialog } from "../ui/FormDialog.tsx";

/** Confirmation dialog for soft-deleting a Space to Trash, offering Archive instead and warning about external linked pages. */
export function DeleteSpaceDialog(props: {
  space: Pick<Space, "id" | "name">;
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

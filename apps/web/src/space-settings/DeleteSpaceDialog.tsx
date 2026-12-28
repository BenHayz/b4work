import type { Space } from "@b4work/contracts";
import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api.ts";
import { formatExternalLinkedPagesWarning } from "../lib/moveToast.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { useUndoableChange } from "../lib/useUndoableChange.ts";
import { BidiSentence } from "../ui/BidiText.tsx";
import { FormDialog } from "../ui/FormDialog.tsx";

/** Confirmation dialog for soft-deleting a Space to Trash, warning about external linked pages. */
export function DeleteSpaceDialog(props: {
  space: Pick<Space, "id" | "name">;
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

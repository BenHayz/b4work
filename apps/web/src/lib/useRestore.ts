import type { RestoreTrashInput } from "@b4work/contracts";
import { countOf } from "@b4work/contracts/words";
import { api } from "./api.ts";
import { useUndoableChange } from "./useUndoableChange.ts";

/** Takes something out of the trash again. */
export function useRestore() {
  const change = useUndoableChange();
  return {
    isBusy: change.isPending,
    restore: ({ entityType, id, includeParent }: RestoreTrashInput) =>
      change.mutate({
        run: async (options) => {
          const payload: RestoreTrashInput = includeParent
            ? { entityType, id, includeParent: true }
            : { entityType, id };
          const { restored } = await api.restoreTrash(payload, options);
          const extra = restored.restoredSubtaskCount
            ? ` and ${countOf(restored.restoredSubtaskCount, "subtask")}`
            : restored.relinkedItemCount
              ? ` with ${countOf(restored.relinkedItemCount, "item")}`
              : "";
          const notes = restored.warnings.length > 0 ? `. ${restored.warnings.join(" ")}` : "";
          return `Restored "${restored.title}"${extra}${notes}`;
        },
      }),
  };
}

import type { InstantiateItemTemplateInput } from "@b4work/contracts";
import { countOf } from "@b4work/contracts/words";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "./api.ts";
import { queryKeys } from "./queryKeys.ts";
import { useToast } from "./toast.tsx";
import { invalidateWorkspaceItemQueries, useSafeUndo } from "./useItemMutations.ts";

/** Creates an item from one of a Space's templates. With `onOpen`, the message offers to open it. */
export function useRunItemTemplate(onOpen?: (itemId: string) => void) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const safeUndo = useSafeUndo();
  return useMutation({
    mutationFn: (input: InstantiateItemTemplateInput) => api.runItemTemplate(input),
    onSuccess: ({ item, subtasks, batchId }) => {
      invalidateWorkspaceItemQueries(queryClient);
      void queryClient.invalidateQueries({ queryKey: queryKeys.batchesPrefix });
      void queryClient.invalidateQueries({ queryKey: queryKeys.events() });
      const andSubtasks = subtasks.length > 0 ? ` with ${countOf(subtasks.length, "subtask")}` : "";
      toast.push({
        tone: "success",
        message: `Created "${item.title}"${andSubtasks}`,
        actionLabel: "Undo",
        onAction: () =>
          safeUndo.undoBatch(batchId, {
            onSuccess: (res) => {
              const undoBatchId = res.events[0]?.batchId;
              toast.push({
                tone: "info",
                message: `Reverted "${item.title}"`,
                actionLabel: undoBatchId ? "Redo" : undefined,
                onAction: undoBatchId ? () => safeUndo.redoUndoBatch(undoBatchId) : undefined,
              });
            },
          }),
        secondaryActionLabel: onOpen && "Open",
        onSecondaryAction: onOpen && (() => onOpen(item.id)),
      });
    },
  });
}

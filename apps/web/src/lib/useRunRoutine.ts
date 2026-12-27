import type { ScheduledRoutine } from "@b4work/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "./api.ts";
import { useToast } from "./toast.tsx";
import { useSafeUndo } from "./useItemMutations.ts";

/** Does now what B4Work would do later by itself, such as bringing in what is new on GitHub. */
export function useRunRoutine() {
  const queryClient = useQueryClient();
  const toast = useToast();
  const safeUndo = useSafeUndo();
  return useMutation({
    mutationFn: (routine: ScheduledRoutine) => api.runRoutine(routine.id),
    onSuccess: ({ routine, run, batchId }) => {
      void queryClient.invalidateQueries();
      toast.push({
        tone: run.status === "ok" ? "success" : "error",
        message: `${routine.name}: ${run.summary}`,
        actionLabel: batchId ? "Undo" : undefined,
        onAction: batchId ? () => safeUndo.undoBatch(batchId) : undefined,
      });
    },
  });
}

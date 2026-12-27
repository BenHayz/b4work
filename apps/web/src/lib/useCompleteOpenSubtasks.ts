import { countOf } from "@b4work/contracts/words";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "./api.ts";
import { createClientBatchId } from "./batchId.ts";
import { useToast } from "./toast.tsx";
import { invalidateUndoableQueries } from "./useItemMutations.ts";
import { useOfferUndo } from "./useUndoableChange.ts";

/** Matches `BulkUpdateItemsInputSchema` maximum IDs per request. */
const BULK_CHUNK_SIZE = 200;

export async function completeSubtaskIdsInChunks(
  ids: readonly string[],
  batchId: string,
): Promise<{ updatedCount: number; batchId: string }> {
  const unique = Array.from(new Set(ids));
  const completedAt = new Date().toISOString();
  let updatedCount = 0;
  let writtenBatchId = "";

  for (let i = 0; i < unique.length; i += BULK_CHUNK_SIZE) {
    const chunk = unique.slice(i, i + BULK_CHUNK_SIZE);
    try {
      const res = await api.bulkUpdateItems({ ids: chunk, patch: { completedAt } }, { batchId });
      updatedCount += res.updatedCount;
      if (res.batchId) writtenBatchId = res.batchId;
    } catch (err) {
      if (updatedCount > 0 && writtenBatchId) {
        await api.undoBatch(writtenBatchId).catch(() => {});
      }
      throw err;
    }
  }

  return { updatedCount, batchId: updatedCount > 0 ? writtenBatchId : "" };
}

/** Completes open subtasks from a toast action, chunking >200 IDs and handling errors/no-ops cleanly. */
export function useCompleteOpenSubtasks() {
  const queryClient = useQueryClient();
  const toast = useToast();
  const offerUndo = useOfferUndo();

  return useMutation({
    mutationFn: async (openSubtaskIds: readonly string[]) => {
      const batchId = createClientBatchId();
      return completeSubtaskIdsInChunks(openSubtaskIds, batchId);
    },
    onSuccess: ({ updatedCount, batchId }) => {
      if (updatedCount > 0 && batchId) {
        offerUndo(`Completed ${countOf(updatedCount, "subtask")}`, batchId, {
          topic: "completed",
        });
      } else {
        toast.push({
          tone: "info",
          topic: "completed",
          message: "All subtasks are already done",
        });
      }
    },
    onError: (err) => {
      toast.push({
        tone: "error",
        message: err instanceof Error ? err.message : "Could not complete subtasks",
      });
    },
    meta: { showsOwnError: true },
    onSettled: () => invalidateUndoableQueries(queryClient),
  });
}

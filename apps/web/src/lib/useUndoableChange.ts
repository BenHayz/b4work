import { useMutation, useQueryClient } from "@tanstack/react-query";
import { createClientBatchId } from "./batchId.ts";
import { useToast } from "./toast.tsx";
import { invalidateUndoableQueries, useSafeUndo } from "./useItemMutations.ts";

/** Something to do next, such as opening what is new. */
interface NextStep {
  label: string;
  run: () => void;
}

/** Says what happened, with a button that takes it back. */
export function useOfferUndo() {
  const toast = useToast();
  const safeUndo = useSafeUndo();
  return (
    message: string,
    batchId: string,
    options: {
      /** What this says takes the place of an earlier message on the same topic. */
      topic?: string;
      next?: NextStep;
    } = {},
  ): void =>
    toast.push({
      tone: "success",
      message,
      topic: options.topic,
      actionLabel: "Undo",
      onAction: () => safeUndo.undoBatch(batchId),
      secondaryActionLabel: options.next?.label,
      onSecondaryAction: options.next?.run,
    });
}

interface UndoableChange {
  /** Does everything under one batch id, and says what it did. */
  run: (options: { batchId: string }) => Promise<string | { message: string; next?: NextStep }>;
  /** What it says takes the place of an earlier message on the same topic. */
  topic?: string;
}

/** A change that says what it did, and that can be undone from there. */
export function useUndoableChange(
  options: {
    /** For a dialog, which covers messages. */
    showsOwnError?: boolean;
  } = {},
) {
  const queryClient = useQueryClient();
  const offerUndo = useOfferUndo();
  return useMutation({
    mutationFn: async ({ run, topic }: UndoableChange) => {
      const batchId = createClientBatchId();
      const done = await run({ batchId });
      const { message, next } = typeof done === "string" ? { message: done } : done;
      offerUndo(message, batchId, { topic, next });
    },
    // Also after an error, because then something else is true than what the page shows
    onSettled: () => invalidateUndoableQueries(queryClient),
    meta: { showsOwnError: options.showsOwnError },
  });
}

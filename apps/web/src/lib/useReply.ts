import type { Item, ReplyHandbackMode, T3Delivery } from "@b4work/contracts";
import { useIsMutating, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "./api.ts";
import { queryKeys } from "./queryKeys.ts";
import { type ToastItem, useToast } from "./toast.tsx";
import { invalidateWorkspaceItemQueries, useSafeUndo } from "./useItemMutations.ts";

/** What becomes of an item with a reply, unless someone says otherwise. */
export function mainHandback(agentsOn: boolean): ReplyHandbackMode {
  return agentsOn ? "agent" : "clear";
}

const SAVED: Record<ReplyHandbackMode, (title: string) => string> = {
  agent: (title) => `Replied, and "${title}" is with the agent again`,
  complete: (title) => `Replied, and completed "${title}"`,
  clear: (title) => `Replied to "${title}"`,
};

function describeDelivery(
  delivery: T3Delivery,
  body: string,
  title: string,
): Pick<ToastItem, "tone" | "message"> {
  switch (delivery.status) {
    case "sent":
      return { tone: "success", message: `Sent to the agent that works on "${title}"` };
    case "soon":
      return { tone: "success", message: `Answered "${body}" on "${title}"` };
    case "waits":
      return {
        tone: "info",
        message: "T3 Code doesn't answer right now. The agent gets this once it does.",
      };
    case "refused":
      return { tone: "error", message: delivery.problem };
  }
}

/** Whether something that someone wrote on an item is on its way, wherever they wrote it. */
export function useIsWriting(item: Item) {
  const mutationKey = ["write-on-item", item.id];
  const queryClient = useQueryClient();
  return {
    mutationKey,
    isWriting: useIsMutating({ mutationKey }) > 0,
    /** As of right now. The second click of a double click can come before a button changes. */
    isWritingNow: () => queryClient.isMutating({ mutationKey }) > 0,
  };
}

/** Answers what an item waits for, or tells its agent something, and says what becomes of that. */
export function useReply(
  item: Item,
  options: {
    /** Whether they get a few seconds to take it back before an agent in T3 Code reads it. */
    letsUndo?: boolean;
    onSent?: (body: string) => void;
  } = {},
) {
  const { letsUndo, onSent } = options;
  const queryClient = useQueryClient();
  const toast = useToast();
  const safeUndo = useSafeUndo();
  const { mutationKey, isWritingNow } = useIsWriting(item);
  const { mutate } = useMutation({
    mutationKey,
    mutationFn: (reply: { body: string; handback: ReplyHandbackMode }) =>
      api.replyToItem(item.id, { ...reply, letsUndo, expectedVersion: item.version }),
    onSuccess: ({ batchId, delivery }, { body, handback }) => {
      onSent?.(body);
      invalidateWorkspaceItemQueries(queryClient);
      void queryClient.invalidateQueries({ queryKey: queryKeys.batchesPrefix });
      const undo = { actionLabel: "Undo", onAction: () => safeUndo.undoBatch(batchId) };
      toast.push({
        ...(delivery
          ? describeDelivery(delivery, body, item.title)
          : { tone: "success", message: SAVED[handback](item.title) }),
        // What an agent has read can't be taken back
        ...(delivery?.status !== "sent" && delivery?.status !== "refused" && undo),
      });
    },
  });
  /** `handback` says what happens to the item then. */
  return (body: string, handback: ReplyHandbackMode) => {
    if (!isWritingNow()) mutate({ body, handback });
  };
}

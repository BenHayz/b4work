import type { Item, ReplyHandbackMode, T3Delivery } from "@b4work/contracts";
import { agentLabelForNotice, answerFollowUpMessage, readHandedIn } from "@b4work/contracts/agents";
import { countOf } from "@b4work/contracts/words";
import { useIsMutating, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "./api.ts";
import { queryKeys } from "./queryKeys.ts";
import { type ToastItem, useToast } from "./toast.tsx";
import { useCompleteOpenSubtasks } from "./useCompleteOpenSubtasks.ts";
import { useCopyText } from "./useCopyText.ts";
import { invalidateWorkspaceItemQueries, useSafeUndo } from "./useItemMutations.ts";

/** What becomes of an item with a reply, unless someone says otherwise. */
export function mainHandback(agentsOn: boolean): ReplyHandbackMode {
  return agentsOn ? "agent" : "clear";
}

function describeLocalSaved(item: Item, handback: ReplyHandbackMode, wasHandedIn: boolean): string {
  if (handback === "agent") {
    const who = agentLabelForNotice(item);
    return wasHandedIn
      ? `Asked ${who} for changes. Tell ${who} to go on`
      : `Answered. Tell ${who} to go on`;
  }
  if (handback === "complete") {
    return `Replied, and completed "${item.title}"`;
  }
  return `Replied to "${item.title}"`;
}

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
  const copyText = useCopyText();
  const completeSubtasks = useCompleteOpenSubtasks();
  const { mutationKey, isWritingNow } = useIsWriting(item);
  const { mutate } = useMutation({
    mutationKey,
    mutationFn: (reply: {
      body: string;
      handback: ReplyHandbackMode;
      wasHandedIn: boolean;
      questionId?: string;
    }) =>
      api.replyToItem(item.id, {
        body: reply.body,
        handback: reply.handback,
        ...(reply.questionId ? { questionId: reply.questionId } : {}),
        letsUndo,
        expectedVersion: item.version,
      }),
    onSuccess: (
      { batchId, delivery, openSubtaskIds, remainingQuestions },
      { body, handback, wasHandedIn },
    ) => {
      onSent?.(body);
      invalidateWorkspaceItemQueries(queryClient);
      void queryClient.invalidateQueries({ queryKey: queryKeys.batchesPrefix });
      void queryClient.invalidateQueries({ queryKey: queryKeys.itemTimelinePrefix });
      const undo = { actionLabel: "Undo", onAction: () => safeUndo.undoBatch(batchId) };
      if (remainingQuestions && remainingQuestions > 0) {
        toast.push({
          tone: "success",
          message: `Answered "${body}" on "${item.title}". ${countOf(remainingQuestions, "question")} left`,
          ...undo,
        });
        return;
      }
      if (delivery) {
        toast.push({
          ...describeDelivery(delivery, body, item.title),
          // What an agent has read can't be taken back
          ...(delivery.status !== "sent" && delivery.status !== "refused" && undo),
        });
        return;
      }

      const baseMessage = describeLocalSaved(item, handback, wasHandedIn);
      if (handback === "agent") {
        toast.push({
          tone: "success",
          message: baseMessage,
          ...undo,
          secondaryActionLabel: "Copy",
          onSecondaryAction: () =>
            void copyText(
              answerFollowUpMessage(item.title),
              "the message for the agent",
              "Your browser doesn't allow it at this address.",
            ),
        });
        return;
      }

      const openIds = openSubtaskIds && openSubtaskIds.length > 0 ? openSubtaskIds : null;
      const message = openIds
        ? `${baseMessage}. ${countOf(openIds.length, "subtask")} ${openIds.length === 1 ? "is" : "are"} still open`
        : baseMessage;
      toast.push({
        tone: "success",
        message,
        ...undo,
        ...(openIds && {
          secondaryActionLabel: "Complete them",
          onSecondaryAction: () => completeSubtasks.mutate(openIds),
        }),
      });
    },
  });
  /** `handback` says what happens to the item then. */
  return (body: string, handback: ReplyHandbackMode, questionId?: string) => {
    if (!isWritingNow()) {
      mutate({ body, handback, wasHandedIn: readHandedIn(item) !== null, questionId });
    }
  };
}

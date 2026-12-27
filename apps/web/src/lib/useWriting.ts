import type { Item, ReplyHandbackMode } from "@b4work/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { RefObject } from "react";
import { api } from "./api.ts";
import { takeOutSent, useUnsentText } from "./unsentTexts.ts";
import { useAddFiles } from "./useAddFiles.ts";
import { invalidateWorkspaceItemQueries } from "./useItemMutations.ts";
import { useIsWriting, useReply } from "./useReply.ts";

/** What someone writes: the answer that an item waits for, something for its agent, or a note. */
export type Purpose = "answer" | "message" | "note";

export const MAX_COMMENT_LENGTH = 4000;

/** Lets someone write on an item, and keeps their text until it is sent. */
export function useWriting(
  item: Item,
  options: {
    purpose: Purpose;
    boxRef: RefObject<HTMLTextAreaElement | null>;
    /** Everything that they wrote is on its way or there. */
    onSent?: () => void;
  },
) {
  const { purpose, boxRef, onSent } = options;
  const queryClient = useQueryClient();
  // The answer to one question is none to the next
  const { text, hasNewPurpose, write } = useUnsentText(
    item.id,
    purpose === "answer" ? `answer: ${item.waitingNote}` : purpose,
  );
  const files = useAddFiles({
    value: text,
    onChange: write,
    boxRef,
    maxLength: MAX_COMMENT_LENGTH,
  });

  const finish = (sent: string) => {
    if (!takeOutSent(item.id, sent)) onSent?.();
  };
  const { mutationKey, isWriting, isWritingNow } = useIsWriting(item);
  const sendReply = useReply(item, { onSent: finish });
  const comment = useMutation({
    mutationKey,
    mutationFn: (body: string) => api.addItemComment(item.id, { kind: "note", body }),
    onSuccess: (_comment, body) => finish(body),
    onSettled: () => invalidateWorkspaceItemQueries(queryClient),
  });

  const body = text.trim();
  const isTooLong = body.length > MAX_COMMENT_LENGTH;
  const canSend = !isWriting && body !== "" && !isTooLong && files.status === "";

  return {
    text,
    write,
    files,
    boxRef,
    purpose,
    /** Whether sending it does something else by now than when they began to write. */
    hasNewPurpose,
    isTooLong,
    maxLength: MAX_COMMENT_LENGTH,
    canSend,
    /** Answers, or tells the agent something. `handback` says what happens to the item then. */
    reply: (handback: ReplyHandbackMode) => {
      if (canSend) sendReply(body, handback);
    },
    comment: () => {
      if (canSend && !isWritingNow()) comment.mutate(body);
    },
  };
}
export type Writing = ReturnType<typeof useWriting>;

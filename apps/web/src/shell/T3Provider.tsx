import type { BootstrapPayload, Item, WorkOnItemInput } from "@b4work/contracts";
import { readAgentRef } from "@b4work/contracts/agents";
import { useMutation, useMutationState, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, Suspense, useMemo, useState } from "react";
import { areAgentsOn } from "../lib/agents.ts";
import { api } from "../lib/api.ts";
import { isItemOpen } from "../lib/items.ts";
import { lazyRetry } from "../lib/lazyRetry.tsx";
import { type T3, T3_OFF, T3Context } from "../lib/t3.ts";
import { type ToastItem, useToast } from "../lib/toast.tsx";
import { createTurns } from "../lib/turns.ts";
import { invalidateWorkspaceItemQueries } from "../lib/useItemMutations.ts";

export const LazyProjectDialog = lazyRetry(() =>
  import("./ProjectDialog.tsx").then((m) => ({ default: m.ProjectDialog })),
);

const START_AGENT = { mutationKey: ["start-agent"], status: "pending" } as const;
/** A browser opens only six connections to B4Work, and each start keeps one for a few seconds. */
const inTurn = createTurns(3);

interface Start {
  item: Item;
  where?: WorkOnItemInput;
  saveText?: () => Promise<void>;
}
const startOf = ({ state }: { state: { variables?: unknown } }) => state.variables as Start;

/** Starts agents on items, wherever someone does that, and asks where they should work. */
export function T3Provider({
  bootstrap,
  children,
}: {
  bootstrap: BootstrapPayload;
  children: ReactNode;
}) {
  const queryClient = useQueryClient();
  const toast = useToast();
  /** What someone has to choose a project for. */
  const [question, setQuestion] = useState<Start | null>(null);

  const { mutate: openChat } = useMutation({
    mutationFn: (item: Item) => api.openT3Chat(item.id),
  });

  /** Says how a start goes. Each message takes the place of the last one about this item. */
  const tell = ({ item }: Start, message: Omit<ToastItem, "id" | "topic">) =>
    toast.push({ ...message, topic: `start:${item.id}` });

  const { mutate: startAgent } = useMutation({
    mutationKey: START_AGENT.mutationKey,
    mutationFn: async ({ item, where = {}, saveText }: Start) => {
      await saveText?.();
      return inTurn(() => api.workOnItem(item.id, where));
    },
    onMutate: (start) =>
      tell(start, { tone: "info", message: `Starting an agent on "${start.item.title}"…` }),
    onSuccess: (result, start) => {
      const { item, saveText } = start;
      if (result.status === "started") {
        return tell(start, {
          tone: "success",
          message: `Started an agent on "${item.title}" in ${result.projectTitle}`,
          actionLabel: "Open in T3",
          onAction: () => openChat(item),
        });
      }
      // By now a dialog could open over something that someone is writing
      tell(start, {
        tone: "info",
        message: `Where should an agent work on "${item.title}"?`,
        actionLabel: "Choose",
        onAction: () => setQuestion({ item, saveText }),
      });
    },
    onError: (error, start) =>
      tell(start, {
        tone: "error",
        message: `Starting an agent on "${start.item.title}" didn't work. ${error.message}`,
      }),
    onSettled: () => invalidateWorkspaceItemQueries(queryClient),
    meta: { showsOwnError: true },
  });
  const starts = useMutationState({ filters: START_AGENT, select: startOf });

  const t3 = useMemo((): T3 => {
    if (!bootstrap.t3) return T3_OFF;
    const chatItemIds = new Set(bootstrap.t3.chatItemIds);
    const waitingReplyItemIds = new Set(bootstrap.t3.waitingReplyItemIds ?? []);
    const spaceIds = new Set<string | null>(bootstrap.t3.spaceIds);
    const hasChat = ({ id }: Item) => chatItemIds.has(id);
    const hasWaitingReply = ({ id }: Item) => waitingReplyItemIds.has(id);
    return {
      isOn: true,
      canStart: (item) =>
        isItemOpen(item, bootstrap.spaces) && areAgentsOn(bootstrap, item.spaceId),
      isStarting: ({ id }) => starts.some(({ item }) => item.id === id),
      start: (item, { asksWhere = false, saveText } = {}) => {
        // As of right now, because the second click of a double click comes fast
        const onTheirWay = queryClient.getMutationCache().findAll(START_AGENT).map(startOf);
        if (onTheirWay.some((start) => start.item.id === item.id)) return;
        // Someone can have chosen one for the whole Space with a start that is still on its way
        const forSpace = onTheirWay.findLast(
          (start) => start.where?.isForSpace && start.item.spaceId === item.spaceId,
        );
        const isKnown = forSpace !== undefined || spaceIds.has(item.spaceId);
        const hasAgent = item.waitingOn === "agent" && readAgentRef(item) !== null;
        if (asksWhere || hasAgent || !isKnown) setQuestion({ item, saveText });
        else startAgent({ item, saveText, where: { projectId: forSpace?.where?.projectId } });
      },
      hasChat,
      hasWaitingReply,
      openChat,
    };
  }, [bootstrap, starts, startAgent, openChat, queryClient]);

  return (
    <T3Context.Provider value={t3}>
      {children}
      {question && (
        <Suspense fallback={null}>
          <LazyProjectDialog
            key={question.item.id}
            item={question.item}
            space={
              bootstrap.spaces.find(({ space }) => space.id === question.item.spaceId)?.space ??
              null
            }
            saveText={question.saveText}
            onStart={(where) => {
              setQuestion(null);
              startAgent({ ...question, where });
            }}
            onClose={() => setQuestion(null)}
          />
        </Suspense>
      )}
    </T3Context.Provider>
  );
}

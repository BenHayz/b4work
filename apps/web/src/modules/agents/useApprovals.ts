import type { ApproveProposalInput, Proposal, ProposalDiffSummary } from "@b4work/contracts";
import { formatProposalDoneMessage } from "@b4work/contracts/proposalSummary";
import {
  appendSentence,
  formatBulkEndedRepeatNote,
  formatSingleEndedRepeatNote,
} from "@b4work/contracts/recurrence";
import { countOf } from "@b4work/contracts/words";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef } from "react";
import { api } from "../../lib/api.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { useToast } from "../../lib/toast.tsx";
import { useSafeUndo } from "../../lib/useItemMutations.ts";

/** Longer than a double click takes. */
const PAUSE_MS = 700;
/** The server takes no more in one go. */
const MAX_AT_ONCE = 50;
/** Shared mutation scope so approve, approve-safe, and reject never overlap. */
const APPROVALS_SCOPE = { id: "approvals" } as const;

/** What agents want to do, in one Space or in all of them, and this person's yes or no. */
export function useApprovals(spaceId?: string, enabled = true) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const safeUndo = useSafeUndo();
  const { data, isError, refetch } = useQuery({
    enabled,
    queryKey: queryKeys.proposals("all", spaceId),
    queryFn: () => api.listProposals({ status: "all", spaceId, limit: 100 }),
  });

  // Once a request is answered, the next one moves up, right under the pointer. The second click of
  // a double click must not answer that one too, and synchronous rapid clicks must never fire twice.
  const pausedUntil = useRef(0);
  const inFlightRef = useRef(false);
  const pause = () => {
    pausedUntil.current = Date.now() + PAUSE_MS;
  };
  const isPaused = () => Date.now() < pausedUntil.current;

  async function reload(): Promise<void> {
    pause();
    await queryClient.invalidateQueries();
    pause();
  }

  function offerUndo(message: string, batchId: string | null, tone: "success" | "error"): void {
    toast.push({
      tone,
      message,
      ...(batchId && { actionLabel: "Undo", onAction: () => safeUndo.undoBatch(batchId) }),
    });
  }

  const approve = useMutation({
    scope: APPROVALS_SCOPE,
    mutationFn: ({
      request,
      input,
    }: {
      request: Proposal;
      diff?: ProposalDiffSummary;
      input?: ApproveProposalInput;
    }) => (input ? api.approveProposal(request.id, input) : api.approveProposal(request.id)),
    onSuccess: async (
      { proposal, result, batchId, endedRepeat, endedRepeatCount, addedCount, proposedCount },
      { diff },
    ) => {
      await reload();
      if (proposal.status === "failed") {
        const message = proposal.error?.includes("in the meantime, so nothing was changed")
          ? proposal.error
          : `Approved "${proposal.title}", but it failed: ${proposal.error}`;
        offerUndo(message, null, "error");
      } else {
        const isBulk = Boolean(diff?.affected) && !diff?.entityId;
        const resultObj =
          result && typeof result === "object" ? (result as Record<string, unknown>) : null;
        const bulkTotal =
          typeof resultObj?.updatedCount === "number"
            ? resultObj.updatedCount +
              (typeof resultObj.affectedSubtasks === "number" ? resultObj.affectedSubtasks : 0)
            : typeof resultObj?.count === "number"
              ? resultObj.count
              : diff?.affected?.total;
        const repeatNote = isBulk
          ? formatBulkEndedRepeatNote(endedRepeatCount, bulkTotal)
          : formatSingleEndedRepeatNote({ endedRepeat, endedRepeatCount });
        const baseMessage =
          addedCount !== undefined && proposedCount !== undefined && addedCount !== proposedCount
            ? `Added ${addedCount} of ${proposedCount} ${proposedCount === 1 ? "item" : "items"}`
            : formatProposalDoneMessage(diff, proposal.title);
        offerUndo(appendSentence(baseMessage, repeatNote), batchId, "success");
      }
    },
    onSettled: () => {
      inFlightRef.current = false;
    },
  });

  const approveAll = useMutation({
    scope: APPROVALS_SCOPE,
    mutationFn: (proposalIds: string[]) => api.approveSafeProposals({ proposalIds, spaceId }),
    onSuccess: async ({ batchId, executed, failed, skipped }) => {
      await reload();
      const left = failed.length + skipped.length;
      offerUndo(
        `Approved ${countOf(executed.length, "request")}${left > 0 ? `, but not ${left}` : ""}`,
        batchId,
        failed.length > 0 ? "error" : "success",
      );
    },
    onSettled: () => {
      inFlightRef.current = false;
    },
  });

  const reject = useMutation({
    scope: APPROVALS_SCOPE,
    mutationFn: ({ request, reason }: { request: Proposal; reason?: string }) =>
      reason ? api.rejectProposal(request.id, reason) : api.rejectProposal(request.id),
    onSuccess: async ({ proposal }, { reason }) => {
      await reload();
      toast.push({
        tone: "info",
        message: reason
          ? `Asked the agent to look again at "${proposal.title}"`
          : `Rejected "${proposal.title}"`,
      });
    },
    onSettled: () => {
      inFlightRef.current = false;
    },
  });

  const requests = data?.proposals ?? [];
  const harmlessIds = data?.harmlessIds ?? [];
  return {
    isLoaded: Boolean(data),
    isError,
    refetch,
    waiting: requests.filter(({ status }) => status === "pending"),
    earlier: requests.filter(({ status }) => status !== "pending"),
    diffs: data?.diffs ?? {},
    /** Those that can be approved in one go, or allowed without asking again. */
    harmlessIds,
    isBusy: approve.isPending || approveAll.isPending || reject.isPending,
    /** Before a button that asks again takes the place of the one just clicked. */
    pause,
    approve: (request: Proposal, input?: ApproveProposalInput) => {
      if (inFlightRef.current || isPaused()) return;
      inFlightRef.current = true;
      pause();
      approve.mutate({ request, diff: data?.diffs[request.id], input });
    },
    approveHarmless: () => {
      const batch = harmlessIds.slice(0, MAX_AT_ONCE);
      if (batch.length === 0 || inFlightRef.current || isPaused()) return;
      inFlightRef.current = true;
      pause();
      approveAll.mutate(batch);
    },
    reject: (request: Proposal, reason?: string) => {
      if (inFlightRef.current || isPaused()) return;
      inFlightRef.current = true;
      pause();
      reject.mutate({ request, reason });
    },
  };
}

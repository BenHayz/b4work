import type { BootstrapPayload, Item, Proposal, StandingOrderCommandId } from "@b4work/contracts";
import { agentName } from "@b4work/contracts/agents";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { areAgentsOn } from "../../lib/agents.ts";
import { api } from "../../lib/api.ts";
import { formatMoment } from "../../lib/date.ts";
import { isModuleOnAnywhere } from "../../lib/modules.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { useItemActions } from "../../lib/useItemActions.ts";
import { useOpenPage } from "../../lib/useOpenPage.ts";
import { SECONDARY_BUTTON } from "../../ui/buttonStyles.ts";
import { LoadError } from "../../ui/LoadError.tsx";
import { LIST_CARD } from "../../ui/listStyles.ts";
import { Section } from "../../ui/Section.tsx";
import { WaitingRow } from "../../ui/WaitingRow.tsx";
import { RuleDialog, useRules } from "./AllowedActions.tsx";
import { ApprovalCard } from "./ApprovalCard.tsx";
import { useApprovals } from "./useApprovals.ts";

const MAX_EARLIER = 20;

/** What agents ask for, and items that wait for this person: everywhere, or in one Space. */
export function NeedsMe(props: {
  bootstrap: BootstrapPayload;
  spaceId?: string;
  /** The items that wait, as the page has loaded them. */
  waiting: {
    data?: {
      items: readonly Item[];
      total?: number;
      activeBlockerCounts?: Record<string, number>;
    };
    isError: boolean;
    refetch: () => unknown;
  };
  /** Shows also when there is nothing, and what was approved earlier. */
  showsAll?: boolean;
  /** Optional handler to open the full list when only a slice is loaded (e.g. Space overview). */
  onShowAll?: () => void;
  onOpenItem: (itemId: string) => void;
}) {
  const { bootstrap, spaceId, waiting, showsAll, onShowAll, onOpenItem } = props;
  const globalAgentsEnabled = bootstrap.modules.some(
    (m) => m.manifest.id === "agents" && m.globalMode === "enabled" && m.effectiveEnabled,
  );
  const anyAgentsOn = spaceId
    ? areAgentsOn(bootstrap, spaceId)
    : isModuleOnAnywhere(bootstrap, "agents");
  const approvals = useApprovals(spaceId, anyAgentsOn);
  const rules = useRules(spaceId, anyAgentsOn).data?.standingOrders ?? [];
  const actions = useItemActions();
  const { openPage } = useOpenPage({ bootstrap, spaceId: spaceId ?? null });
  const [allowing, setAllowing] = useState<Proposal | null>(null);
  const [showAllInline, setShowAllInline] = useState(false);
  const allWaiting = useQuery({
    enabled: showAllInline,
    queryKey: queryKeys.waitingItems("me", spaceId),
    queryFn: () =>
      api.listItems({
        spaceId,
        waitingOn: "me",
        includeCompleted: false,
        urgentFirst: true,
      }),
  });

  const isAllowed = (request: Proposal) =>
    rules.some(
      (rule) =>
        rule.enabled &&
        rule.commandId === request.commandId &&
        (rule.actorId === null || rule.actorId === request.requestedBy) &&
        (rule.spaceId === null || rule.spaceId === request.spaceId),
    );
  /** The rule for exactly this, which can be switched off. */
  const savedRule = allowing
    ? rules.find(
        (rule) =>
          rule.commandId === allowing.commandId &&
          rule.actorId === allowing.requestedBy &&
          rule.spaceId === allowing.spaceId,
      )
    : undefined;

  const effectiveWaiting = showAllInline && allWaiting.data ? allWaiting.data : waiting.data;
  const items = effectiveWaiting?.items ?? [];
  const totalWaiting = Math.max(items.length, effectiveWaiting?.total ?? items.length);
  const shownCount = approvals.waiting.length + items.length;
  const count = approvals.waiting.length + totalWaiting;
  const isCut = totalWaiting > items.length;
  const headingCount = isCut ? `${shownCount} of ${count}` : count;
  const spaceSlug = spaceId
    ? bootstrap.spaces.find(({ space }) => space.id === spaceId)?.space.slug
    : undefined;
  const enabledAgentSpaces = !spaceId
    ? bootstrap.spaces.filter(
        ({ space, modules }) =>
          !space.archivedAt &&
          modules.some((m) => m.manifest.id === "agents" && m.effectiveEnabled),
      )
    : [];
  const singleAgentSpace =
    enabledAgentSpaces.length === 1 &&
    items.every((item) => item.spaceId === enabledAgentSpaces[0]?.space.id) &&
    approvals.waiting.every((request) => request.spaceId === enabledAgentSpaces[0]?.space.id)
      ? enabledAgentSpaces[0]
      : undefined;
  const isLoaded = Boolean(effectiveWaiting) && (approvals.isLoaded || !anyAgentsOn);
  const failed = [approvals, waiting].find((query) => query.isError);
  if (count === 0 && !failed && !showsAll) return null;

  return (
    <Section
      title="Needs me"
      count={headingCount}
      action={
        approvals.harmlessIds.length > 1 && (
          <button
            type="button"
            title="These add something or make a small change, and need no closer look"
            disabled={approvals.isBusy}
            onClick={approvals.approveHarmless}
            className={SECONDARY_BUTTON}
          >
            Approve the {approvals.harmlessIds.length} harmless ones
          </button>
        )
      }
    >
      {failed ? (
        <LoadError message="Could not load what needs you." onRetry={() => void failed.refetch()} />
      ) : count > 0 ? (
        <div className={LIST_CARD}>
          {approvals.waiting.map((request) => (
            <ApprovalCard
              key={request.id}
              request={request}
              diff={approvals.diffs[request.id]}
              disabled={approvals.isBusy}
              onApprove={(input) => approvals.approve(request, input)}
              onReject={(reason) => approvals.reject(request, reason)}
              onAlwaysAllow={
                approvals.harmlessIds.includes(request.id) && !isAllowed(request)
                  ? () => setAllowing(request)
                  : undefined
              }
              onAskAgain={approvals.pause}
              onOpenItem={onOpenItem}
              onOpenPage={(id) => openPage({ id, spaceId: request.spaceId })}
            />
          ))}
          {items.map((item) => (
            <WaitingRow
              key={item.id}
              item={item}
              bootstrap={bootstrap}
              actions={actions}
              blockerCount={effectiveWaiting?.activeBlockerCounts?.[item.id]}
              hideSpace={Boolean(spaceId)}
              onOpenItem={onOpenItem}
            />
          ))}
          {isCut && !showsAll && (
            <div className="flex items-center justify-between gap-2 px-3 py-2 text-xs">
              {showAllInline && allWaiting.isError ? (
                <LoadError
                  message="Could not load the rest of what needs you."
                  onRetry={() => void allWaiting.refetch()}
                />
              ) : (
                <>
                  <span className="text-ink-muted">
                    Showing {shownCount} of {count}
                  </span>
                  {onShowAll ? (
                    <button type="button" onClick={onShowAll} className="text-link">
                      Show all {count}
                    </button>
                  ) : spaceSlug && anyAgentsOn ? (
                    <Link
                      to="/s/$slug"
                      params={{ slug: spaceSlug }}
                      search={{ view: "agents" }}
                      className="text-link"
                    >
                      Show all {count}
                    </Link>
                  ) : !spaceId && globalAgentsEnabled ? (
                    <Link to="/agents" className="text-link">
                      Show all {count}
                    </Link>
                  ) : !spaceId && singleAgentSpace ? (
                    <Link
                      to="/s/$slug"
                      params={{ slug: singleAgentSpace.space.slug }}
                      search={{ view: "agents" }}
                      className="text-link"
                    >
                      Show all {count}
                    </Link>
                  ) : (
                    <button
                      type="button"
                      disabled={showAllInline && allWaiting.isFetching}
                      onClick={() => setShowAllInline(true)}
                      className="text-link disabled:opacity-50"
                    >
                      {showAllInline && allWaiting.isFetching ? "Loading…" : `Show all ${count}`}
                    </button>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      ) : (
        <p className="text-sm text-ink-secondary">
          {isLoaded ? "Nothing needs you right now." : "Loading..."}
        </p>
      )}
      {showsAll && approvals.earlier.length > 0 && (
        <EarlierApprovals requests={approvals.earlier} />
      )}

      {allowing && (
        <RuleDialog
          title="Approve requests like this?"
          confirmLabel="Auto-approve and approve"
          rule={{
            // Only requests of these kinds can be harmless
            commandId: allowing.commandId as StandingOrderCommandId,
            actorId: allowing.requestedBy,
            spaceId: allowing.spaceId,
            maxPerHour: savedRule?.maxPerHour ?? 20,
            enabled: true,
          }}
          savedId={savedRule?.id}
          spaces={bootstrap.spaces}
          onSaved={() => approvals.approve(allowing)}
          onClose={() => setAllowing(null)}
        />
      )}
    </Section>
  );
}

function EarlierApprovals(props: { requests: readonly Proposal[] }) {
  return (
    <details className="text-xs text-ink-secondary">
      <summary className="w-fit cursor-pointer hover:text-ink-primary">Earlier approvals</summary>
      <ul className={`mt-2 ${LIST_CARD}`}>
        {props.requests.slice(0, MAX_EARLIER).map((request) => {
          const changesNote =
            request.status === "executed" &&
            request.result &&
            typeof request.result.changesNote === "string"
              ? request.result.changesNote
              : null;
          return (
            <li key={request.id} className="px-4 py-2.5">
              <p className="text-sm break-words text-ink-primary">{request.title}</p>
              <p className="break-words text-ink-muted">
                {describeOutcome(request)} · {agentName(request.requestedBy)} ·{" "}
                {formatMoment(request.resolvedAt ?? request.createdAt)}
              </p>
              {changesNote && <p className="mt-1 break-words text-ink-secondary">{changesNote}</p>}
            </li>
          );
        })}
      </ul>
    </details>
  );
}

function describeOutcome({ status, resolvedBy, error }: Proposal): string {
  switch (status) {
    case "rejected":
      return error ? `Rejected: ${error}` : "Rejected";
    case "failed":
      return `Failed: ${error}`;
    case "expired":
      return "Expired";
    default:
      return resolvedBy?.startsWith("standing_order:") ? "Approved for you" : "Approved";
  }
}

import type { BootstrapPayload, Item, Proposal, StandingOrderCommandId } from "@b4work/contracts";
import { agentName } from "@b4work/contracts/agents";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { areAgentsOn } from "../../lib/agents.ts";
import { formatMoment } from "../../lib/date.ts";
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
  const agentsOn = spaceId
    ? areAgentsOn(bootstrap, spaceId)
    : bootstrap.modules.some(
        ({ manifest, globalMode }) => manifest.id === "agents" && globalMode !== "disabled",
      );
  const approvals = useApprovals(spaceId, agentsOn);
  const rules = useRules(spaceId, agentsOn).data?.standingOrders ?? [];
  const actions = useItemActions();
  const { openPage } = useOpenPage({ bootstrap, spaceId: spaceId ?? null });
  const [allowing, setAllowing] = useState<Proposal | null>(null);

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

  const items = waiting.data?.items ?? [];
  const totalWaiting = Math.max(items.length, waiting.data?.total ?? items.length);
  const shownCount = approvals.waiting.length + items.length;
  const count = approvals.waiting.length + totalWaiting;
  const isCut = totalWaiting > items.length;
  const headingCount = isCut ? `${shownCount} of ${count}` : count;
  const spaceSlug = spaceId
    ? bootstrap.spaces.find(({ space }) => space.id === spaceId)?.space.slug
    : undefined;
  const isLoaded = Boolean(waiting.data) && (approvals.isLoaded || !agentsOn);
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
              blockerCount={waiting.data?.activeBlockerCounts?.[item.id]}
              hideSpace={Boolean(spaceId)}
              onOpenItem={onOpenItem}
            />
          ))}
          {isCut && !showsAll && (
            <div className="flex items-center justify-between gap-2 px-3 py-2 text-xs">
              <span className="text-ink-muted">
                Showing {shownCount} of {count}
              </span>
              {onShowAll ? (
                <button type="button" onClick={onShowAll} className="text-link">
                  Show all {count}
                </button>
              ) : spaceSlug && agentsOn ? (
                <Link
                  to="/s/$slug"
                  params={{ slug: spaceSlug }}
                  search={{ view: "agents" }}
                  className="text-link"
                >
                  Show all {count}
                </Link>
              ) : !spaceId && agentsOn ? (
                <Link to="/agents" className="text-link">
                  Show all {count}
                </Link>
              ) : null}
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

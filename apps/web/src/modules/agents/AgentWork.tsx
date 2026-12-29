import type { BootstrapPayload, Item } from "@b4work/contracts";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMemo } from "react";
import { BulkChangeList, useBulkChanges } from "../../history/BulkChanges.tsx";
import { areAgentsOn } from "../../lib/agents.ts";
import { useAgentsLastVisit } from "../../lib/agentVisit.ts";
import { api } from "../../lib/api.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { useT3 } from "../../lib/t3.ts";
import { useItemActions } from "../../lib/useItemActions.ts";
import { useOpenPage } from "../../lib/useOpenPage.ts";
import { QUIET_BUTTON } from "../../ui/buttonStyles.ts";
import { LoadError } from "../../ui/LoadError.tsx";
import { LIST_CARD } from "../../ui/listStyles.ts";
import { Section } from "../../ui/Section.tsx";
import { WaitingRow } from "../../ui/WaitingRow.tsx";
import { AllowedActions, useRules } from "./AllowedActions.tsx";
import { NeedsMe } from "./NeedsMe.tsx";

function useWaitingItems(waitingOn: "me" | "agent", spaceId?: string) {
  return useQuery({
    queryKey: queryKeys.waitingItems(waitingOn, spaceId),
    queryFn: () =>
      api.listItems({
        spaceId,
        waitingOn,
        includeCompleted: false,
        ...(waitingOn === "me" ? { urgentFirst: true } : {}),
      }),
  });
}

/** What agents need from this person, what they have, and what they did: everywhere, or in a Space. */
export function AgentWork(props: {
  bootstrap: BootstrapPayload;
  spaceId?: string;
  /** Leaves out what has nothing to show, where there are better things to say. */
  hideEmpty?: boolean;
  onOpenItem: (itemId: string) => void;
}) {
  const { bootstrap, spaceId, hideEmpty, onOpenItem } = props;
  const needsMe = useWaitingItems("me", spaceId);
  const withAgents = useWaitingItems("agent", spaceId);
  const rawWithAgentsItems = withAgents.data?.items ?? [];
  const withAgentsItems = useMemo(
    () => rawWithAgentsItems.filter((item) => areAgentsOn(bootstrap, item.spaceId)),
    [rawWithAgentsItems, bootstrap],
  );
  const hiddenAgentsCount = rawWithAgentsItems.length - withAgentsItems.length;
  const withAgentsCount = Math.max(0, (withAgents.data?.total ?? 0) - hiddenAgentsCount);
  const unreadAnswerIds = useMemo(
    () => new Set(withAgents.data?.unreadAnswerItemIds ?? []),
    [withAgents.data?.unreadAnswerItemIds],
  );
  const unreadItems = useMemo(
    () => withAgentsItems.filter((item) => unreadAnswerIds.has(item.id)),
    [withAgentsItems, unreadAnswerIds],
  );
  const workingItems = useMemo(
    () => withAgentsItems.filter((item) => !unreadAnswerIds.has(item.id)),
    [withAgentsItems, unreadAnswerIds],
  );
  const changes = useBulkChanges({ actorType: "agent", spaceId });
  const lastVisit = useAgentsLastVisit({
    spaceId,
    isLoaded: Boolean(changes.data),
    latestAt: changes.data?.batches[0]?.lastCreatedAt ?? null,
  });
  const hasRules = Boolean(useRules(spaceId).data?.standingOrders.length);
  const actions = useItemActions();
  const { openPage } = useOpenPage({ bootstrap, spaceId: spaceId ?? null, tabSpaceId: spaceId });
  const { isOn: canStartAgents } = useT3();

  const renderRows = (items: readonly Item[], hasUnreadAnswer = false) => (
    <div className={LIST_CARD}>
      {items.map((item) => (
        <WaitingRow
          key={item.id}
          item={item}
          bootstrap={bootstrap}
          actions={actions}
          blockerCount={withAgents.data?.activeBlockerCounts?.[item.id]}
          hideSpace={Boolean(spaceId)}
          hasUnreadAnswer={hasUnreadAnswer}
          onOpenItem={onOpenItem}
        />
      ))}
    </div>
  );

  return (
    <>
      <NeedsMe
        bootstrap={bootstrap}
        spaceId={spaceId}
        waiting={needsMe}
        showsAll={!hideEmpty}
        onOpenItem={onOpenItem}
      />

      {(withAgentsCount > 0 || !hideEmpty) && (
        <Section title="With agents" count={withAgentsCount}>
          {withAgents.isError ? (
            <LoadError
              message="Could not load what agents work on."
              onRetry={() => void withAgents.refetch()}
            />
          ) : withAgentsCount > 0 ? (
            unreadItems.length > 0 ? (
              <div className="space-y-4">
                <section aria-label="Answered, not read yet" className="space-y-1.5">
                  <div className="flex items-center gap-2">
                    <h3 className="text-xs font-medium text-ink-secondary">
                      Answered, not read yet
                    </h3>
                    <span className="text-xs text-ink-muted tabular-nums">
                      {unreadItems.length}
                    </span>
                  </div>
                  {renderRows(unreadItems, true)}
                </section>
                {workingItems.length > 0 && (
                  <section aria-label="Working on it" className="space-y-1.5">
                    <div className="flex items-center gap-2">
                      <h3 className="text-xs font-medium text-ink-secondary">Working on it</h3>
                      <span className="text-xs text-ink-muted tabular-nums">
                        {workingItems.length}
                      </span>
                    </div>
                    {renderRows(workingItems, false)}
                  </section>
                )}
              </div>
            ) : (
              renderRows(withAgentsItems, false)
            )
          ) : (
            <p className="text-sm text-ink-secondary">
              {withAgents.data
                ? `Nothing right now. To give an item to an agent, open it and choose ${canStartAgents ? "Work on it" : "Hand off"}.`
                : "Loading..."}
            </p>
          )}
        </Section>
      )}

      {!hideEmpty && (
        <Section
          title="What agents did"
          action={
            <Link to="/activity" className={QUIET_BUTTON}>
              Open the history
            </Link>
          }
        >
          <BulkChangeList
            found={changes}
            empty="Nothing yet."
            newSince={lastVisit}
            onOpenItem={onOpenItem}
            onOpenPage={(id, pageSpaceId) => openPage({ id, spaceId: pageSpaceId ?? null })}
          />
        </Section>
      )}

      {hasRules && (
        <Section title="Approved for you">
          <AllowedActions spaceId={spaceId} spaces={bootstrap.spaces} />
        </Section>
      )}
    </>
  );
}

import type {
  BootstrapPayload,
  ItemBacklinksResponse,
  PageBacklinksResponse,
  TodaySummary,
  WeeklyReview,
} from "@b4work/contracts";
import type { AgentAccess, B4WorkCore } from "@b4work/core";

/**
 * Filters read responses for scoped `agentToken` callers so Spaces where Agents is switched off
 * (and global/personal items outside Spaces when Agents is in `per_space` mode) never leak.
 */

export function canAgentSeeEntity(
  core: B4WorkCore,
  entityType: string,
  entityId: string,
  access: AgentAccess,
): boolean {
  const spaceIds = core.resolveEntitySpaceIds(entityType, entityId);
  // Fail closed when a Space-scoped entity row is missing or unresolvable
  if (spaceIds.length === 0) return false;
  return spaceIds.every((spaceId) => access.canAccessSpace(spaceId));
}

function pickKeys<T>(record: Record<string, T> | undefined, ids: ReadonlySet<string>) {
  if (!record) return undefined;
  const out: Record<string, T> = {};
  for (const [key, value] of Object.entries(record)) {
    if (ids.has(key)) out[key] = value;
  }
  return out;
}

export function filterBootstrapForAgent(
  core: B4WorkCore,
  payload: BootstrapPayload,
  access: AgentAccess,
  agentKey = "mcp-agent",
): BootstrapPayload {
  const spaces = payload.spaces
    .filter((entry) => access.canAccessSpace(entry.space.id))
    .map((entry) => ({
      ...entry,
      hasRepo: Boolean(entry.space.repoPath),
      space: { ...entry.space, repoPath: null },
    }));
  const labels = payload.labels
    .filter((label) => label.spaceId === null || access.canAccessSpace(label.spaceId))
    .map(({ totalCount: _t, openCount: _o, ...label }) => label);
  const activeCycles = payload.activeCycles?.filter((cycle) =>
    access.canAccessSpace(cycle.spaceId),
  );
  const smartViews = payload.smartViews?.filter(
    (view) =>
      view.filter.spaceId === undefined ||
      view.filter.spaceId === null ||
      access.canAccessSpace(view.filter.spaceId),
  );
  const smartViewById = new Map((smartViews ?? []).map((v) => [v.id, v]));
  const pins = payload.pins.filter((pin) => {
    if (pin.entityType === "item") {
      const item = core.getItem(pin.id);
      return item !== null && access.canAccessSpace(item.spaceId);
    }
    if (pin.entityType === "page") {
      const page = core.getPage(pin.id);
      return page !== null && access.canAccessSpace(page.spaceId);
    }
    if (pin.entityType === "smart_view") {
      return pin.id.startsWith("builtin:") || smartViewById.has(pin.id);
    }
    return access.allowsGlobal;
  });
  const activeFocusSession =
    payload.activeFocusSession && access.canAccessSpace(payload.activeFocusSession.spaceId)
      ? payload.activeFocusSession
      : null;
  const t3 = payload.t3
    ? {
        chatItemIds: payload.t3.chatItemIds.filter((id) => {
          const item = core.getItem(id);
          return item !== null && access.canAccessSpace(item.spaceId);
        }),
        spaceIds: payload.t3.spaceIds.filter((id) => access.canAccessSpace(id)),
        ...(payload.t3.waitingReplyItemIds
          ? {
              waitingReplyItemIds: payload.t3.waitingReplyItemIds.filter((id) => {
                const item = core.getItem(id);
                return item !== null && access.canAccessSpace(item.spaceId);
              }),
            }
          : {}),
      }
    : payload.t3;

  // Recompute counts strictly within the agent's accessible Spaces when restricted
  const isUnrestricted = access.allowsGlobal && spaces.length === payload.spaces.length;
  const counts = isUnrestricted
    ? payload.counts
    : {
        intake: access.allowsGlobal
          ? payload.counts.intake
          : core.countItems({
              spaceId: null,
              type: "intake",
              includeCompleted: false,
              agentSpaceScope: access.scope,
            }),
        today: core.countItems({
          scheduledFor: payload.todayDateKey,
          includeCompleted: false,
          agentSpaceScope: access.scope,
        }),
        todayAttention: core.countItems({
          waitingOn: "me",
          includeCompleted: false,
          agentSpaceScope: access.scope,
        }),
        needsMe: core.countItems({
          waitingOn: "me",
          includeCompleted: false,
          agentSpaceScope: access.scope,
        }),
        waitingOnAgents: core.countItems({
          waitingOn: "agent",
          includeCompleted: false,
          agentSpaceScope: access.scope,
        }),
        pendingProposals: core
          .listProposals({ status: "pending", limit: 200 })
          .filter((p) => access.canAccessSpace(p.spaceId)).length,
        later: core.countItems({
          waitingOn: "date",
          includeCompleted: false,
          agentSpaceScope: access.scope,
        }),
        laterStale: core.countOldLaterItems(payload.todayDateKey, {
          agentSpaceScope: access.scope,
        }),
        untouchedBacklog: core.countUntouchedBacklogItems(payload.todayDateKey, {
          agentSpaceScope: access.scope,
        }),
        openItems: core.countItems({
          includeCompleted: false,
          agentSpaceScope: access.scope,
        }),
        pages: core.countPages({ agentSpaceScope: access.scope }),
      };

  const {
    requireBrowserToken: _requireBrowserToken,
    reminderSettings: _reminderSettings,
    ...publicPayload
  } = payload;
  const answeredByUser = core.listAnsweredByUser({
    agentKey,
    agentSpaceScope: access.scope,
  });

  const agentScope =
    !isUnrestricted || access.globalLevel === "ask"
      ? {
          allowsGlobal: access.allowsGlobal,
          closedSpaceCount: access.closedSpaceCount,
          globalLevel: access.globalLevel,
        }
      : undefined;

  return {
    ...publicPayload,
    backupProblem: null,
    backupCopyProblem: null,
    githubSyncProblem: null,
    spaces,
    labels,
    pins,
    ...(smartViews !== undefined ? { smartViews } : {}),
    ...(activeCycles !== undefined ? { activeCycles } : {}),
    // Never send raw event history to agents (deleted Trash items and old page text live there,
    // and no MCP tool reads bootstrap.recentEvents).
    recentEvents: [],
    activeFocusSession,
    ...(t3 !== undefined ? { t3 } : {}),
    ...(answeredByUser.length > 0 ? { answeredByUser } : {}),
    ...(agentScope ? { agentScope } : {}),
    counts,
  };
}

export function filterTodaySummaryForAgent(
  core: B4WorkCore,
  summary: TodaySummary,
  access: AgentAccess,
  agentKey = "mcp-agent",
): TodaySummary {
  const keep = <T extends { spaceId: string | null }>(items: readonly T[]) =>
    items.filter((item) => access.canAccessSpace(item.spaceId));
  const needsMeItems = keep(summary.needsMeItems);
  const dueItems = summary.dueItems ? keep(summary.dueItems) : undefined;
  const rolloverItems = keep(summary.rolloverItems);
  const scheduledItems = keep(summary.scheduledItems);
  const waitingOnAgentItems = keep(summary.waitingOnAgentItems);
  const visibleIds = new Set(
    [
      ...needsMeItems,
      ...(dueItems ?? []),
      ...rolloverItems,
      ...scheduledItems,
      ...waitingOnAgentItems,
    ].map((item) => item.id),
  );
  const isUnrestricted =
    access.allowsGlobal && core.listSpaces().every((space) => access.canAccessSpace(space.id));
  const needsMeTotal = isUnrestricted
    ? summary.needsMeTotal
    : core.countItems({
        waitingOn: "me",
        includeCompleted: false,
        agentSpaceScope: access.scope,
      });
  const waitingOnAgentTotal = isUnrestricted
    ? summary.waitingOnAgentTotal
    : core.countItems({
        waitingOn: "agent",
        includeCompleted: false,
        agentSpaceScope: access.scope,
      });
  const dueTotal = isUnrestricted ? summary.dueTotal : dueItems?.length;
  const overdueCount = isUnrestricted
    ? summary.overdueCount
    : dueItems?.filter((item) => item.dueAt !== null && item.dueAt.slice(0, 10) < summary.dateKey)
        .length;
  const rolloverTotal = isUnrestricted ? summary.rolloverTotal : rolloverItems.length;
  const scheduledTotal = isUnrestricted ? summary.scheduledTotal : scheduledItems.length;
  const scheduledDoneTotal = isUnrestricted
    ? summary.scheduledDoneTotal
    : scheduledItems.filter((item) => item.completedAt !== null).length;
  const scheduledOpenTotal = isUnrestricted
    ? summary.scheduledOpenTotal
    : scheduledItems.filter((item) => item.completedAt === null).length;
  const unreadAnswerItemIds = core.getUnreadAnswerItemIds(
    waitingOnAgentItems.map((item) => item.id),
    { agentKey, includeT3Delivered: true },
  );
  const upcomingProjects = summary.upcomingProjects?.filter((project) =>
    access.canAccessSpace(project.spaceId),
  );
  return {
    ...summary,
    needsMeItems,
    ...(needsMeTotal !== undefined ? { needsMeTotal } : {}),
    ...(dueItems !== undefined ? { dueItems } : {}),
    ...(dueTotal !== undefined ? { dueTotal } : {}),
    ...(overdueCount !== undefined ? { overdueCount } : {}),
    rolloverItems,
    ...(rolloverTotal !== undefined ? { rolloverTotal } : {}),
    scheduledItems,
    ...(scheduledTotal !== undefined ? { scheduledTotal } : {}),
    ...(scheduledOpenTotal !== undefined ? { scheduledOpenTotal } : {}),
    ...(scheduledDoneTotal !== undefined ? { scheduledDoneTotal } : {}),
    waitingOnAgentItems,
    ...(waitingOnAgentTotal !== undefined ? { waitingOnAgentTotal } : {}),
    unreadAnswerItemIds: unreadAnswerItemIds.length > 0 ? unreadAnswerItemIds : undefined,
    laterCount: core.countItems({
      waitingOn: "date",
      includeCompleted: false,
      agentSpaceScope: access.scope,
    }),
    upcomingProjects:
      upcomingProjects && upcomingProjects.length > 0 ? upcomingProjects : undefined,
    activeBlockerCounts: pickKeys(summary.activeBlockerCounts, visibleIds),
    activeBlockingCounts: pickKeys(summary.activeBlockingCounts, visibleIds),
    subtaskCounts: pickKeys(summary.subtaskCounts, visibleIds),
  };
}

export function filterPageBacklinksForAgent(
  core: B4WorkCore,
  graph: PageBacklinksResponse,
  access: AgentAccess,
): PageBacklinksResponse {
  return {
    ...graph,
    outgoing: graph.outgoing.filter(
      (link) => !link.pageId || canAgentSeeEntity(core, "page", link.pageId, access),
    ),
    backlinks: graph.backlinks.filter((link) => access.canAccessSpace(link.spaceId)),
  };
}

export function filterItemBacklinksForAgent(
  graph: ItemBacklinksResponse,
  access: AgentAccess,
): ItemBacklinksResponse {
  return {
    backlinks: graph.backlinks.filter((link) => access.canAccessSpace(link.spaceId)),
  };
}

export function filterWeeklyReviewForAgent(
  core: B4WorkCore,
  review: WeeklyReview,
  access: AgentAccess,
  dateKey?: string,
): WeeklyReview {
  const isUnrestricted =
    access.allowsGlobal && core.listSpaces().every((space) => access.canAccessSpace(space.id));
  if (isUnrestricted) return review;

  const keep = <T extends { spaceId: string | null }>(items: readonly T[]) =>
    items.filter((item) => access.canAccessSpace(item.spaceId));

  const effectiveDateKey = dateKey ?? core.todayDateKey();
  const needsMe = keep(review.needsMe);
  const needsMeTotal = core.countItems({
    waitingOn: "me",
    includeCompleted: false,
    agentSpaceScope: access.scope,
  });
  const intake = access.allowsGlobal ? review.intake : { items: [], total: 0 };
  const stuckItems = review.stuck.items.filter(({ item }) => access.canAccessSpace(item.spaceId));
  const stuck = { items: stuckItems, total: stuckItems.length };
  const quietProjects = review.quietProjects.filter((project) =>
    access.canAccessSpace(project.spaceId),
  );
  const later = core.listOldLaterItems(effectiveDateKey, { agentSpaceScope: access.scope });
  const untouchedBacklogCount = core.countUntouchedBacklogItems(effectiveDateKey, {
    agentSpaceScope: access.scope,
  });
  const dueSoon = keep(review.dueSoon);
  const visibleIds = new Set(
    [
      ...needsMe,
      ...intake.items,
      ...stuck.items.map(({ item }) => item),
      ...later.items.map(({ item }) => item),
      ...dueSoon,
    ].map((item) => item.id),
  );
  const cycles = review.cycles.filter((cycle) => access.canAccessSpace(cycle.spaceId));
  const doneItems = review.done.doneItems.filter((item) => access.canAccessSpace(item.spaceId));
  const doneSpaces = review.done.spaces.filter((entry) =>
    access.canAccessSpace(entry.space?.id ?? null),
  );
  const doneHabits = review.done.habits.filter((habit) =>
    canAgentSeeEntity(core, "habit", habit.id, access),
  );
  const page = review.page && access.allowsGlobal ? review.page : null;

  return {
    ...review,
    done: {
      ...review.done,
      doneItems,
      spaces: doneSpaces,
      habits: doneHabits,
    },
    needsMe,
    ...(review.needsMeTotal !== undefined ? { needsMeTotal } : {}),
    intake,
    stuck,
    quietProjects,
    later,
    untouchedBacklogCount,
    dueSoon,
    ...(review.dueSoonTotal !== undefined ? { dueSoonTotal: dueSoon.length } : {}),
    activeBlockerCounts: core.getActiveBlockerCounts([...visibleIds]),
    cycles,
    page,
  };
}

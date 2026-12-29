import type {
  BootstrapPayload,
  Item,
  ItemBacklinksResponse,
  PageBacklinksResponse,
  Proposal,
  SmartView,
  SpaceOverview,
  TodaySummary,
  WeeklyReview,
} from "@b4work/contracts";
import type { AgentAccess, B4WorkCore } from "@b4work/core";

/**
 * Filters read responses for scoped `agentToken` callers so Spaces where Agents is switched off
 * (and global/personal items outside Spaces when Agents is in `per_space` mode) never leak.
 */

export function sanitizeItemForAgent(core: B4WorkCore, item: Item, access: AgentAccess): Item {
  let next = item;
  if (item.blockedByIds.length > 0) {
    const visible = item.blockedByIds.filter((id) => {
      const blocker = core.getItem(id);
      return blocker !== null && access.canAccessSpace(blocker.spaceId);
    });
    if (visible.length !== item.blockedByIds.length) {
      next = { ...next, blockedByIds: visible };
    }
  }
  const rawCycleHistory = item.meta?.cycleHistory;
  if (Array.isArray(rawCycleHistory) && rawCycleHistory.length > 0) {
    const visibleCycles = rawCycleHistory.filter((cid) => {
      if (typeof cid !== "string") return false;
      const cycle = core.getCycle(cid);
      return cycle !== null && access.canAccessSpace(cycle.spaceId);
    });
    if (visibleCycles.length !== rawCycleHistory.length) {
      const nextMeta = { ...next.meta };
      if (visibleCycles.length > 0) {
        nextMeta.cycleHistory = visibleCycles;
      } else {
        delete nextMeta.cycleHistory;
      }
      next = { ...next, meta: nextMeta };
    }
  }
  return next;
}

export function sanitizeItemsForAgent(
  core: B4WorkCore,
  items: readonly Item[],
  access: AgentAccess,
): Item[] {
  return items.map((item) => sanitizeItemForAgent(core, item, access));
}

function isItemLike(value: unknown): value is Item {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    typeof (value as { id?: unknown }).id === "string" &&
    Array.isArray((value as { blockedByIds?: unknown }).blockedByIds) &&
    typeof (value as { meta?: unknown }).meta === "object" &&
    (value as { meta?: unknown }).meta !== null
  );
}

export function redactDeepRepoPath<T>(val: T): T {
  if (!val || typeof val !== "object") return val;
  if (Array.isArray(val)) {
    return val.map((el) => redactDeepRepoPath(el)) as unknown as T;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    out[k] = k === "repoPath" ? null : redactDeepRepoPath(v);
  }
  return out as T;
}

/**
 * Sanitizes command execution results returned to scoped agents (`POST /api/commands/:commandId`,
 * ask-mode auto-approvals, and Standing-Order auto-approved proposals) so closed-Space
 * `blockedByIds`, closed-Space `meta.cycleHistory` UUIDs, and `repoPath` values never leak.
 */
export function sanitizeAgentCommandResult<T>(
  core: B4WorkCore,
  commandId: string,
  result: T,
  access: AgentAccess,
): T {
  const redacted = redactDeepRepoPath(result);
  if (!redacted || typeof redacted !== "object") return redacted;

  if (isItemLike(redacted)) {
    return sanitizeItemForAgent(core, redacted, access) as unknown as T;
  }

  if (Array.isArray(redacted)) {
    return redacted.map((el) =>
      isItemLike(el) ? sanitizeItemForAgent(core, el, access) : el,
    ) as unknown as T;
  }

  const record = redacted as Record<string, unknown>;
  let changed = false;
  const next: Record<string, unknown> = { ...record };

  if (isItemLike(record.item)) {
    next.item = sanitizeItemForAgent(core, record.item, access);
    changed = true;
  }
  if (Array.isArray(record.items)) {
    next.items = record.items.map((el) =>
      isItemLike(el) ? sanitizeItemForAgent(core, el, access) : el,
    );
    changed = true;
  }
  if (Array.isArray(record.subtasks)) {
    next.subtasks = record.subtasks.map((el) =>
      isItemLike(el) ? sanitizeItemForAgent(core, el, access) : el,
    );
    changed = true;
  }

  void commandId;
  return (changed ? next : redacted) as T;
}

export function sanitizeSpaceOverviewForAgent(
  core: B4WorkCore,
  overview: SpaceOverview,
  access: AgentAccess,
): SpaceOverview {
  const approvalsWaiting = core
    .listProposals({ spaceId: overview.space.id, status: "pending", limit: 200 })
    .filter((proposal) => canAgentSeeProposal(core, proposal, access)).length;
  return {
    ...overview,
    approvalsWaiting,
    needsMe: sanitizeItemsForAgent(core, overview.needsMe, access),
    upNext: sanitizeItemsForAgent(core, overview.upNext, access),
  };
}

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

export function canAgentSeeSmartView(
  core: B4WorkCore,
  view: SmartView,
  access: AgentAccess,
): boolean {
  if (view.filter.spaceIds.some((spaceId) => !access.canAccessSpace(spaceId))) {
    return false;
  }
  for (const labelId of view.filter.labelIds) {
    const label = core.getLabel(labelId);
    if (label && label.spaceId !== null && !access.canAccessSpace(label.spaceId)) {
      return false;
    }
  }
  for (const projectId of view.filter.projectIds ?? []) {
    if (projectId === "none" || projectId === "null") continue;
    const project = core.getProject(projectId);
    if (project && !access.canAccessSpace(project.spaceId)) {
      return false;
    }
  }
  return true;
}

export function canAgentSeeProposal(
  core: B4WorkCore,
  proposal: Pick<Proposal, "spaceId" | "commandId" | "payload">,
  access: AgentAccess,
): boolean {
  const spaceIds = core.resolveProposalSpaceIds(proposal);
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
  options: { preScoped?: boolean } = {},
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
  const smartViews = payload.smartViews?.filter((view) => canAgentSeeSmartView(core, view, access));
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
    payload.activeFocusSession &&
    canAgentSeeEntity(core, "focus_session", payload.activeFocusSession.id, access)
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

  // Recompute counts strictly within the agent's accessible Spaces using the exact human SQL
  // predicates whenever restricted (or reuse already-scoped counts from `getBootstrap({ agentSpaceScope })`).
  const isUnrestricted = access.allowsGlobal && spaces.length === payload.spaces.length;
  const counts = isUnrestricted
    ? payload.counts
    : (() => {
        const scopedItems = options.preScoped
          ? null
          : core.countBootstrapItems(payload.todayDateKey, access.scope);
        return {
          intake: scopedItems ? scopedItems.intake : payload.counts.intake,
          today: scopedItems ? scopedItems.today : payload.counts.today,
          todayAttention: scopedItems ? scopedItems.todayAttention : payload.counts.todayAttention,
          needsMe: scopedItems ? scopedItems.needsMe : payload.counts.needsMe,
          waitingOnAgents: scopedItems
            ? scopedItems.waitingOnAgents
            : payload.counts.waitingOnAgents,
          pendingProposals: core
            .listProposals({ status: "pending", limit: 200 })
            .filter((p) => canAgentSeeProposal(core, p, access)).length,
          later: scopedItems ? scopedItems.later : payload.counts.later,
          laterStale: options.preScoped
            ? payload.counts.laterStale
            : core.countOldLaterItems(payload.todayDateKey, {
                agentSpaceScope: access.scope,
              }),
          untouchedBacklog: options.preScoped
            ? payload.counts.untouchedBacklog
            : core.countUntouchedBacklogItems(payload.todayDateKey, {
                agentSpaceScope: access.scope,
              }),
          openItems: scopedItems ? scopedItems.openItems : payload.counts.openItems,
          pages: options.preScoped
            ? payload.counts.pages
            : core.countPages({ agentSpaceScope: access.scope }),
        };
      })();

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
    sample: null,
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
  options: { preScoped?: boolean } = {},
): TodaySummary {
  const isUnrestricted =
    access.allowsGlobal && core.listSpaces().every((space) => access.canAccessSpace(space.id));
  const base =
    options.preScoped || isUnrestricted
      ? summary
      : core.getTodaySummary(summary.dateKey, { agentSpaceScope: access.scope });
  const keep = (items: readonly Item[]) =>
    sanitizeItemsForAgent(
      core,
      items.filter((item) => access.canAccessSpace(item.spaceId)),
      access,
    );
  const needsMeItems = keep(base.needsMeItems);
  const dueItems = base.dueItems ? keep(base.dueItems) : undefined;
  const rolloverItems = keep(base.rolloverItems);
  const scheduledItems = keep(base.scheduledItems);
  const waitingOnAgentItems = keep(base.waitingOnAgentItems);
  const visibleIds = new Set(
    [
      ...needsMeItems,
      ...(dueItems ?? []),
      ...rolloverItems,
      ...scheduledItems,
      ...waitingOnAgentItems,
    ].map((item) => item.id),
  );
  const unreadAnswerItemIds = core.getUnreadAnswerItemIds(
    waitingOnAgentItems.map((item) => item.id),
    { agentKey, includeT3Delivered: true },
  );
  const upcomingProjects = base.upcomingProjects?.filter((project) =>
    access.canAccessSpace(project.spaceId),
  );
  return {
    ...base,
    needsMeItems,
    ...(dueItems !== undefined ? { dueItems } : {}),
    rolloverItems,
    scheduledItems,
    waitingOnAgentItems,
    unreadAnswerItemIds: unreadAnswerItemIds.length > 0 ? unreadAnswerItemIds : undefined,
    upcomingProjects:
      upcomingProjects && upcomingProjects.length > 0 ? upcomingProjects : undefined,
    activeBlockerCounts: pickKeys(base.activeBlockerCounts, visibleIds),
    activeBlockingCounts: pickKeys(base.activeBlockingCounts, visibleIds),
    subtaskCounts: pickKeys(base.subtaskCounts, visibleIds),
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

  const keep = (items: readonly Item[]) =>
    sanitizeItemsForAgent(
      core,
      items.filter((item) => access.canAccessSpace(item.spaceId)),
      access,
    );

  const effectiveDateKey = dateKey ?? core.todayDateKey();
  const needsMe = keep(review.needsMe);
  const needsMeTotal = core.countItems({
    waitingOn: "me",
    includeCompleted: false,
    agentSpaceScope: access.scope,
  });
  const intake = access.allowsGlobal
    ? { items: keep(review.intake.items), total: review.intake.total }
    : { items: [], total: 0 };
  const stuckItems = review.stuck.items
    .filter(({ item }) => access.canAccessSpace(item.spaceId))
    .map((entry) => ({ ...entry, item: sanitizeItemForAgent(core, entry.item, access) }));
  const stuck = { items: stuckItems, total: stuckItems.length };
  const quietProjects = review.quietProjects.filter((project) =>
    access.canAccessSpace(project.spaceId),
  );
  const rawLater = core.listOldLaterItems(effectiveDateKey, { agentSpaceScope: access.scope });
  const later = {
    ...rawLater,
    items: rawLater.items.map((entry) => ({
      ...entry,
      item: sanitizeItemForAgent(core, entry.item, access),
    })),
  };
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
  const done = core.summarizeMetricsDays({
    days: 7,
    dateKey: review.to,
    agentSpaceScope: access.scope,
  });
  const page = review.page && access.allowsGlobal ? review.page : null;

  return {
    ...review,
    done,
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

import {
  type BootstrapPayload,
  type HabitWithProgress,
  type Item,
  type Proposal,
  type SpaceGitStatus,
  type SpaceOverview,
  type TodaySummary,
  agentName,
  cleanLine,
  cleanText,
  shiftDateKey,
} from "@b4work/contracts";
import { path, type AgentApi, orIfOff } from "./api.ts";
import { type ItemCounts, atMost, describeItem, describeSpace, toLocalTime } from "./describe.ts";
import { shortId } from "./ids.ts";
import { Names, fieldsOf } from "./names.ts";
import { defineTool, name } from "./tool.ts";

const MAX_IN_BRIEFING = 25;
const MAX_RECENT_DECLINED_REQUESTS = 15;
const RECENT_DECISION_DAYS = 7;

type Today = { summary: Partial<TodaySummary> };
type ProposalsPage = { proposals: Proposal[] };

export async function readBriefing(api: AgentApi) {
  const [names, bootstrap, { summary }, rejected, failed] = await Promise.all([
    Names.load(api),
    api.get<BootstrapPayload>("/api/bootstrap"),
    api.get<Today>("/api/today").catch(orIfOff<Today>({ summary: {} })),
    api
      .get<ProposalsPage>("/api/proposals", { status: "rejected", limit: 25 })
      .catch(orIfOff<ProposalsPage>({ proposals: [] })),
    api
      .get<ProposalsPage>("/api/proposals", { status: "failed", limit: 25 })
      .catch(orIfOff<ProposalsPage>({ proposals: [] })),
  ]);

  const cutoffDate = shiftDateKey(bootstrap.todayDateKey, -RECENT_DECISION_DAYS);
  const recentDeclined = [...rejected.proposals, ...failed.proposals]
    .filter((proposal) => {
      const decidedDay = toLocalTime(proposal.resolvedAt ?? proposal.createdAt)?.slice(0, 10);
      return Boolean(decidedDay && decidedDay >= cutoffDate);
    })
    .sort((a, b) => {
      const timeA = a.resolvedAt ?? a.createdAt;
      const timeB = b.resolvedAt ?? b.createdAt;
      return timeB.localeCompare(timeA);
    })
    .map((proposal) => ({
      id: shortId(proposal.id),
      title: cleanLine(proposal.title),
      from: cleanLine(agentName(proposal.requestedBy)),
      status: proposal.status,
      reason: proposal.error ? cleanText(proposal.error) : proposal.error,
      decidedAt: toLocalTime(proposal.resolvedAt ?? proposal.createdAt),
    }));

  // An item can be in several of the lists. Once is enough to describe it
  const described = new Set<string>();
  const list = (items: readonly Item[] = [], total?: number) =>
    atMost(
      MAX_IN_BRIEFING,
      items.map((item) => {
        if (described.has(item.id)) return { id: shortId(item.id), title: cleanLine(item.title) };
        described.add(item.id);
        return describeItem(item, names, summary);
      }),
      total,
    );
  const { counts, activeFocusSession: focus } = bootstrap;
  return {
    date: bootstrap.todayDateKey,
    waitingForUser: list(summary.needsMeItems, summary.needsMeTotal),
    due: list(summary.dueItems, summary.dueTotal),
    today: list(summary.scheduledItems, summary.scheduledTotal),
    fromEarlier: list(summary.rolloverItems, summary.rolloverTotal),
    withAgents: list(summary.waitingOnAgentItems, summary.waitingOnAgentTotal),
    rejectedOrFailedRequests: atMost(MAX_RECENT_DECLINED_REQUESTS, recentDeclined),
    focus: focus && {
      on: cleanLine(focus.label),
      itemId: focus.itemId && shortId(focus.itemId),
      minutes: focus.plannedMinutes,
      since: toLocalTime(focus.startedAt),
    },
    counts: {
      openItems: counts.openItems,
      waitingForUser: summary.needsMeItems ? undefined : counts.needsMe || undefined,
      inIntake: counts.intake || undefined,
      forLater: counts.later || undefined,
      inLaterOver4Weeks: counts.laterStale || undefined,
      untouchedOver90Days: counts.untouchedBacklog || undefined,
      waitingForApproval: counts.pendingProposals || undefined,
      pages: counts.pages || undefined,
    },
    pinned: bootstrap.pins.map(({ entityType, id, title }) => ({
      kind: entityType === "smart_view" ? "view" : entityType,
      id: entityType === "smart_view" ? undefined : shortId(id),
      title: cleanLine(title),
    })),
    spaces: names.spaces.map((space) => describeSpace(space, names)),
    labels: names.labelsFor(undefined).map((label) => cleanLine(label.name)),
    views: bootstrap.smartViews?.map((view) => cleanLine(view.name)),
  };
}

export const getBriefing = defineTool({
  name: "b4work_get_briefing",
  title: "See what is going on",
  about:
    "What matters today, any requests that were rejected or failed recently, and every Space with its instructions, statuses, labels, templates and cycles.",
  effect: "reads",
  input: {},
  run: (_input, { api }) => readBriefing(api),
});

export async function readSpace(api: AgentApi, given: string) {
  const names = await Names.load(api);
  const entry = names.findSpace(given);
  const { id } = entry.space;
  const listOpen = (query: Record<string, string | number | boolean>) =>
    api.get<ItemCounts & { items: Item[]; total: number }>("/api/items", {
      spaceId: id,
      includeCompleted: false,
      ...query,
    });
  const [{ overview }, open, withAgents, repository] = await Promise.all([
    api.get<{ overview: SpaceOverview }>(path`/api/spaces/${id}/overview`),
    listOpen({ topLevelOnly: true, limit: 50 }),
    listOpen({ waitingOn: "agent", limit: 25 }),
    entry.hasRepo ? readRepository(api, id) : undefined,
  ]);

  const list = (items: readonly Item[], counts: ItemCounts) =>
    items.map((item) => ({ ...describeItem(item, names, counts), space: undefined }));
  const first = [...withAgents.items, ...overview.upNext];
  const listedFirst = new Set(first.map((item) => item.id));
  const others = open.items.filter((item) => !listedFirst.has(item.id));
  const more = open.total - others.length - first.filter((item) => !item.parentId).length;
  const started = overview.statuses.filter(({ group }) => group === "in_progress");
  return {
    ...describeSpace(entry, names),
    labels: names.labelsFor(entry).map((label) => cleanLine(label.name)),
    statuses: overview.statuses.map(({ name, group, items }) => ({
      name: cleanLine(name),
      kind: group,
      items,
    })),
    fields: fieldsOf(entry).map(({ label, type, options }) => ({
      name: cleanLine(label),
      type,
      options: options.map(cleanLine),
    })),
    templates: overview.templates.map(({ name, title, subtasks }) => ({
      name: cleanLine(name),
      title: cleanLine(title),
      subtasks: subtasks.length || undefined,
    })),
    cycles: overview.cycles.map(({ cycle, completedItems, totalItems }) => ({
      name: cleanLine(cycle.name),
      status: cycle.status,
      from: cycle.startDate,
      to: cycle.endDate,
      done: completedItems,
      total: totalItems,
    })),
    counts: {
      inProgress: started.reduce((sum, { items }) => sum + items, 0) || undefined,
      blocked: overview.open.blocked || undefined,
      waitingForUser: (overview.needsMeTotal ?? overview.needsMe.length) || undefined,
      withAgents: overview.open.withAgents || undefined,
      overdue: overview.open.overdue || undefined,
      dueInNext7Days: overview.open.dueNext7Days || undefined,
      doneInLast7Days: overview.last7Days.total.itemsDone || undefined,
    },
    hasRepository: undefined,
    repository,
    withAgents: list(withAgents.items, withAgents),
    nextUp: list(overview.upNext, overview),
    otherOpenItems: [...list(others, open), ...(more > 0 ? [`and ${more} more`] : [])],
    pages: atMost(
      overview.pages.length,
      overview.pages.map((page) => ({ id: shortId(page.id), title: cleanLine(page.title) })),
      overview.pagesTotal,
      "see b4work_list_pages",
    ),
    habits: overview.habits.map((habit) => ({ ...describeHabit(habit, names), space: undefined })),
  };
}

/** What the user has checked out. Never where it is, which can say more than they want. */
async function readRepository(api: AgentApi, spaceId: string) {
  const { repo } = await api.get<{ repo: SpaceGitStatus }>(path`/api/spaces/${spaceId}/repo`);
  return {
    problem: repo.error ? cleanLine(repo.error) : repo.error,
    branch: repo.branch ? cleanLine(repo.branch) : repo.branch,
    ahead: repo.ahead || undefined,
    behind: repo.behind || undefined,
    changedFiles: repo.totalChangedFiles || undefined,
    lastCommits: repo.recentCommits
      .slice(0, 5)
      .map(({ shortHash, subject }) => cleanLine(`${shortHash} ${subject}`)),
  };
}

export const getSpaceContext = defineTool({
  name: "b4work_get_space_context",
  title: "Read about a Space",
  about:
    "Everything to know before you work in a Space: the user's instructions, its statuses, labels, fields, templates and cycles, its open items, pages and repository.",
  effect: "reads",
  input: { space: name() },
  run: ({ space }, { api }) => readSpace(api, space),
});

function describeHabit(entry: HabitWithProgress, names: Names) {
  const { habit } = entry;
  const spaceName = names.spaceName(habit.spaceId);
  return {
    id: shortId(habit.id),
    title: cleanLine(habit.title),
    space: spaceName ? cleanLine(spaceName) : undefined,
    daysPerWeek: habit.targetPerWeek,
    doneToday: entry.completedToday,
    doneThisWeek: entry.completedThisWeek,
    weeksInARow: entry.weeksInARow || undefined,
  };
}

export const listHabits = defineTool({
  name: "b4work_list_habits",
  title: "List habits",
  about: "Lists habits, and how they are going this week, which starts on Monday.",
  effect: "reads",
  input: { space: name().optional() },
  async run({ space }, { api }) {
    const names = await Names.load(api);
    const { habits } = await api.get<{ habits: HabitWithProgress[] }>("/api/habits", {
      spaceId: space && names.findSpace(space).space.id,
    });
    return { total: habits.length, habits: habits.map((habit) => describeHabit(habit, names)) };
  },
});

import {
  agentName,
  type BootstrapPayload,
  cleanLine,
  cleanText,
  describeProjectProgress,
  describeQuietProject,
  type HabitWithProgress,
  type Item,
  isSameItemAgent,
  isSilentAgentReturn,
  type Proposal,
  readAgentLastSignAt,
  readAgentStartedAt,
  type SpaceGitStatus,
  type SpaceOverview,
  shiftDateKey,
  type TodaySummary,
  type WeeklyReview,
} from "@b4work/contracts";
import type { ReviewedWeek } from "@b4work/contracts/weeklyReview";
import { z } from "zod";
import { type AgentApi, orIfOff, path } from "./api.ts";
import {
  atMost,
  describeItem,
  describeSpace,
  formatBriefingDate,
  type ItemCounts,
  toLocalTime,
} from "./describe.ts";
import { shortId } from "./ids.ts";
import { fieldsOf, Names } from "./names.ts";
import { day, defineTool, name } from "./tool.ts";

const MAX_IN_BRIEFING = 25;
const MAX_RECENT_DECLINED_REQUESTS = 15;
const RECENT_DECISION_DAYS = 7;

type Today = { summary: Partial<TodaySummary> };
type ProposalsPage = { proposals: Proposal[] };

function describeWeeklyReview(review: WeeklyReview, names: Names) {
  const spaceLabel = (spaceId: string | null, fallback?: string) => {
    if (spaceId === null) return "No Space";
    const resolved = names.spaceName(spaceId) ?? fallback;
    return resolved ? cleanLine(resolved) : "Space";
  };
  const spaceStats = new Map<
    string,
    {
      space: string;
      itemsDone?: number;
      itemsDoneByAgents?: number;
      focusMinutes?: number;
      focusSessions?: number;
      habitsDone?: number;
    }
  >();
  for (const entry of review.done.spaces) {
    const key = entry.space?.id ?? "";
    spaceStats.set(key, {
      space: spaceLabel(entry.space?.id ?? null, entry.space?.name),
      itemsDone: entry.itemsDone || undefined,
      itemsDoneByAgents: entry.itemsDoneByAgents || undefined,
      focusMinutes: entry.focusMinutes || undefined,
      focusSessions: entry.focusSessions || undefined,
    });
  }
  for (const habit of review.done.habits) {
    if (habit.daysDone <= 0) continue;
    const spaceId = habit.spaceId ?? null;
    const key = spaceId ?? "";
    const existing = spaceStats.get(key) ?? { space: spaceLabel(spaceId) };
    existing.habitsDone = (existing.habitsDone ?? 0) + habit.daysDone;
    spaceStats.set(key, existing);
  }
  return {
    from: review.from,
    to: review.to,
    total: {
      itemsDone: review.done.total.itemsDone,
      itemsDoneByAgents: review.done.total.itemsDoneByAgents || undefined,
      focusMinutes: review.done.total.focusMinutes || undefined,
      focusSessions: review.done.total.focusSessions || undefined,
    },
    previousWeek: {
      itemsDone: review.done.before.itemsDone || undefined,
      itemsDoneByAgents: review.done.before.itemsDoneByAgents || undefined,
      focusMinutes: review.done.before.focusMinutes || undefined,
      focusSessions: review.done.before.focusSessions || undefined,
    },
    bySpace: [...spaceStats.values()],
    byDay: review.done.days
      .filter((day) => day.itemsDone > 0 || day.focusMinutes > 0 || day.habitsDone > 0)
      .map((day) => ({
        date: day.dateKey,
        itemsDone: day.itemsDone || undefined,
        itemsDoneByAgents: day.itemsDoneByAgents || undefined,
        focusMinutes: day.focusMinutes || undefined,
        focusSessions: day.focusSessions || undefined,
        habitsDone: day.habitsDone || undefined,
      })),
    habits: review.done.habits.map((habit) => {
      const spaceName = habit.spaceId ? names.spaceName(habit.spaceId) : undefined;
      return {
        id: shortId(habit.id),
        title: cleanLine(habit.title),
        space: spaceName ? cleanLine(spaceName) : undefined,
        daysDone: habit.daysDone,
        daysPlanned: habit.daysPlanned,
      };
    }),
    doneItems: atMost(
      MAX_IN_BRIEFING,
      review.done.doneItems.map((item) => {
        const spaceName = item.spaceId ? names.spaceName(item.spaceId) : undefined;
        return {
          id: shortId(item.id),
          title: cleanLine(item.title),
          partOf: item.parentTitle ? cleanLine(item.parentTitle) : undefined,
          space: spaceName ? cleanLine(spaceName) : undefined,
          date: item.dateKey,
          by: item.agentId ? cleanLine(agentName(item.agentId)) : undefined,
        };
      }),
      review.done.total.itemsDone,
    ),
    estimates: review.done.estimates ?? undefined,
    stuck: atMost(
      MAX_IN_BRIEFING,
      review.stuck.items.map(({ item, lastChange }) => ({
        ...describeItem(item, names, review),
        lastChange: toLocalTime(lastChange),
      })),
      review.stuck.total,
    ),
    quietProjects: review.quietProjects.map((project) => ({
      space: cleanLine(project.spaceName),
      openItems: project.openItems,
      progress: describeProjectProgress(project.doneItems, project.totalItems) ?? undefined,
      targetDate: project.targetDate ?? undefined,
      lastDoneAt: toLocalTime(project.lastDoneAt),
      lastActivityAt: toLocalTime(project.lastActivityAt),
      status: cleanLine(describeQuietProject(project, review.to)),
    })),
    later: atMost(
      MAX_IN_BRIEFING,
      review.later.items.map(({ item, since }) => ({
        ...describeItem(item, names, review),
        since: toLocalTime(since),
      })),
      review.later.total,
    ),
    untouchedOver90Days: review.untouchedBacklogCount || undefined,
    page: review.page && {
      id: shortId(review.page.id),
      title: cleanLine(review.page.title),
    },
  };
}

function agentWorkMetadata(item: Item, agentId?: string) {
  const sinceIso =
    readAgentStartedAt(item.meta) ??
    (typeof item.meta.waitingSince === "string" ? item.meta.waitingSince : item.updatedAt);
  const lastSignIso = readAgentLastSignAt(item.meta);
  const yours = agentId ? isSameItemAgent(item, agentId) : false;
  return {
    yours: yours || undefined,
    since: toLocalTime(sinceIso),
    lastSign: toLocalTime(lastSignIso),
  };
}

export async function readBriefing(api: AgentApi, week?: ReviewedWeek, agentId?: string) {
  const [names, bootstrap, { summary }, rejected, failed, weekly] = await Promise.all([
    Names.load(api),
    api.get<BootstrapPayload>("/api/bootstrap"),
    api.get<Today>("/api/today").catch(orIfOff<Today>({ summary: {} }, "today")),
    api
      .get<ProposalsPage>("/api/proposals", { status: "rejected", limit: 25 })
      .catch(orIfOff<ProposalsPage>({ proposals: [] })),
    api
      .get<ProposalsPage>("/api/proposals", { status: "failed", limit: 25 })
      .catch(orIfOff<ProposalsPage>({ proposals: [] })),
    week
      ? api
          .get<{ review: WeeklyReview }>("/api/weekly-review", { week })
          .catch(orIfOff<{ review: WeeklyReview } | null>(null, "today"))
      : Promise.resolve(null),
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

  const answeredEntries = (bootstrap.answeredByUser ?? []).map((entry) => {
    const spaceName = names.spaceName(entry.spaceId);
    return {
      itemId: shortId(entry.itemId),
      title: cleanLine(entry.title),
      space: spaceName ? cleanLine(spaceName) : undefined,
      kind: entry.kind,
      question: entry.question ? cleanLine(entry.question) : undefined,
      answer: cleanText(entry.answer),
      answeredAt: toLocalTime(entry.answeredAt),
    };
  });
  const unreadAnswerIds = new Set<string>([
    ...(bootstrap.answeredByUser ?? [])
      .filter((entry) => entry.kind !== "approved")
      .map((entry) => entry.itemId),
    ...(summary.unreadAnswerItemIds ?? []),
  ]);

  // An item can be in several of the lists. Once is enough to describe it
  const described = new Set<string>();
  const describeOnce = (item: Item) => {
    if (described.has(item.id)) {
      return {
        id: shortId(item.id),
        title: cleanLine(item.title),
        parentId: item.parentId ? shortId(item.parentId) : undefined,
        partOf: item.parentTitle ? cleanLine(item.parentTitle) : undefined,
      };
    }
    described.add(item.id);
    const describedItem = describeItem(item, names, summary);
    if (unreadAnswerIds.has(item.id)) {
      return { ...describedItem, waitingNote: undefined, unreadAnswer: true };
    }
    return describedItem;
  };
  const list = (items: readonly Item[] = [], total?: number) =>
    atMost(MAX_IN_BRIEFING, items.map(describeOnce), total);
  const listWaitingForUser = (items: readonly Item[] = [], total?: number) =>
    atMost(
      MAX_IN_BRIEFING,
      items.map((item) => {
        const base = describeOnce(item);
        if (agentId && isSilentAgentReturn(item) && isSameItemAgent(item, agentId)) {
          return { ...base, ...agentWorkMetadata(item, agentId) };
        }
        return base;
      }),
      total,
    );
  const listWithAgents = (items: readonly Item[] = [], total?: number) =>
    atMost(
      MAX_IN_BRIEFING,
      items.map((item) => ({ ...describeOnce(item), ...agentWorkMetadata(item, agentId) })),
      total,
    );
  const { counts, activeFocusSession: focus } = bootstrap;
  return {
    date: formatBriefingDate(bootstrap.todayDateKey),
    answeredByUser: atMost(MAX_IN_BRIEFING, answeredEntries),
    waitingForUser: listWaitingForUser(summary.needsMeItems, summary.needsMeTotal),
    due: list(summary.dueItems, summary.dueTotal),
    today: list(summary.scheduledItems, summary.scheduledTotal),
    fromEarlier: list(summary.rolloverItems, summary.rolloverTotal),
    withAgents: listWithAgents(summary.waitingOnAgentItems, summary.waitingOnAgentTotal),
    upcomingProjects: (summary.upcomingProjects ?? []).map((project) => ({
      space: cleanLine(project.spaceName),
      targetDate: project.targetDate,
      progress: describeProjectProgress(project.doneItems, project.totalItems) ?? undefined,
      openItems: project.openItems,
      dueAfterTarget: project.dueAfterTargetCount || undefined,
    })),
    weeklyReview: weekly && describeWeeklyReview(weekly.review, names),
    rejectedOrFailedRequests: atMost(MAX_RECENT_DECLINED_REQUESTS, recentDeclined),
    focus: focus && {
      on: cleanLine(focus.label),
      itemId: focus.itemId && shortId(focus.itemId),
      minutes: focus.plannedMinutes ?? undefined,
      openEnded: focus.plannedMinutes === null ? true : undefined,
      paused: focus.status === "paused" ? true : undefined,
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
    pinned: bootstrap.pins.map((pin) => ({
      kind: pin.entityType === "smart_view" ? "view" : pin.entityType,
      id: pin.entityType === "smart_view" ? undefined : shortId(pin.id),
      title: cleanLine(pin.title),
      partOf: pin.entityType === "item" && pin.parentTitle ? cleanLine(pin.parentTitle) : undefined,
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
    "What matters today, upcoming project target dates, unread user answers/change requests/approvals (answeredByUser), any requests that were rejected or failed recently, every Space with its instructions, target date, progress, statuses, labels, templates and cycles, and optionally a Monday–Sunday weekly review (done items, focus time by Space, habits, and projects standing still).",
  effect: "reads",
  input: {
    week: z
      .enum(["this", "last"])
      .optional()
      .describe("Include a Monday–Sunday weekly review for this week or last week"),
  },
  run: ({ week }, { api, getAgentId }) => readBriefing(api, week, getAgentId()),
});

export async function readSpace(api: AgentApi, given: string, agentId?: string) {
  const names = await Names.load(api);
  const entry = await names.findSpace(given);
  const { id } = entry.space;
  const listOpen = (query: Record<string, string | number | boolean>) =>
    api.get<ItemCounts & { items: Item[]; total: number; unreadAnswerItemIds?: string[] }>(
      "/api/items",
      {
        spaceId: id,
        includeCompleted: false,
        ...query,
      },
    );
  const [{ overview }, open, withAgents, repository] = await Promise.all([
    api.get<{ overview: SpaceOverview }>(path`/api/spaces/${id}/overview`),
    listOpen({ topLevelOnly: true, limit: 50 }),
    listOpen({ waitingOn: "agent", limit: 25 }),
    entry.hasRepo ? readRepository(api, id) : undefined,
  ]);

  const unreadAnswerIds = new Set<string>([
    ...(open.unreadAnswerItemIds ?? []),
    ...(withAgents.unreadAnswerItemIds ?? []),
  ]);
  const list = (items: readonly Item[], counts: ItemCounts) =>
    items.map((item) => {
      const described = { ...describeItem(item, names, counts), space: undefined };
      return unreadAnswerIds.has(item.id)
        ? { ...described, waitingNote: undefined, unreadAnswer: true }
        : described;
    });
  const first = [...withAgents.items, ...overview.upNext];
  const listedFirst = new Set(first.map((item) => item.id));
  const others = open.items.filter((item) => !listedFirst.has(item.id));
  const more = open.total - others.length - first.filter((item) => !item.parentId).length;
  const started = overview.statuses.filter(({ group }) => group === "in_progress");
  return {
    ...describeSpace(entry, names),
    targetDate: overview.targetDate ?? undefined,
    progress: describeProjectProgress(overview.progress.done, overview.progress.total) ?? undefined,
    dueAfterTarget: overview.dueAfterTargetCount || undefined,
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
      focusMinutesInLast7Days: overview.last7Days.total.focusMinutes || undefined,
    },
    hasRepository: undefined,
    repository,
    withAgents: withAgents.items.map((item) => ({
      ...describeItem(item, names, withAgents),
      space: undefined,
      ...agentWorkMetadata(item, agentId),
    })),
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
    "Everything to know before you work in a Space: the user's instructions, its target date and progress, statuses, labels, fields, templates and cycles, its open items, pages and repository.",
  effect: "reads",
  input: { space: name() },
  run: ({ space }, { api, getAgentId }) => readSpace(api, space, getAgentId()),
});

function describeHabit(entry: HabitWithProgress, names: Names, includeRange = false) {
  const { habit } = entry;
  const spaceName = names.spaceName(habit.spaceId);
  const rangeDays = includeRange ? (entry.rangeDays ?? []) : undefined;
  return {
    id: shortId(habit.id),
    title: cleanLine(habit.title),
    space: spaceName ? cleanLine(spaceName) : undefined,
    daysPerWeek: habit.targetPerWeek,
    doneToday: entry.completedToday,
    doneThisWeek: entry.completedThisWeek,
    weeksInARow: entry.weeksInARow || undefined,
    ...(rangeDays !== undefined
      ? {
          doneInRange: rangeDays.filter((day) => day.completed).length,
          days: rangeDays.map((day) => ({
            date: day.dateKey,
            ...(day.completed ? {} : { done: false }),
            ...(day.note ? { note: cleanText(day.note) } : {}),
          })),
        }
      : {}),
  };
}

export const listHabits = defineTool({
  name: "b4work_list_habits",
  title: "List habits",
  about:
    "Lists habits and how they are going this week (starting Monday). Pass from (and optional to) to see logged days and notes in a date range.",
  effect: "reads",
  input: {
    space: name().optional(),
    from: day().optional().describe("First day of a date range, such as 2026-12-21"),
    to: day().optional().describe("Last day of the range (defaults to today)"),
  },
  async run({ space, from, to }, { api }) {
    if (to !== undefined && from === undefined) {
      throw new Error('Give "from" as well when setting "to".');
    }
    const names = await Names.load(api);
    const spaceEntry = space ? await names.findSpace(space) : undefined;
    const response = await api.get<{ habits: HabitWithProgress[]; from?: string; to?: string }>(
      "/api/habits",
      {
        spaceId: spaceEntry?.space.id,
        from,
        to,
      },
    );
    const includeRange = from !== undefined;
    return {
      ...(includeRange ? { from: response.from ?? from, to: response.to ?? to } : {}),
      total: response.habits.length,
      habits: response.habits.map((habit) => describeHabit(habit, names, includeRange)),
    };
  },
});

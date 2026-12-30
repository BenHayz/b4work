import {
  agentName,
  type BootstrapPayload,
  cleanLine,
  cleanText,
  describeProjectProgress,
  describeQuietProject,
  getLocalDateKey,
  type HabitEntry,
  type HabitWithProgress,
  type Item,
  isSameItemAgent,
  isSilentAgentReturn,
  type Project,
  type ProjectWithProgress,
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
import { type AgentApi, type Command, orIfOff, path } from "./api.ts";
import {
  atMost,
  describeItem,
  describeSpace,
  formatBriefingDate,
  type ItemCounts,
  toLocalTime,
} from "./describe.ts";
import { isId, shortId } from "./ids.ts";
import { fieldsOf, isNamed, Names, notFound } from "./names.ts";
import { day, defineTool, type Input, line, name, text, version } from "./tool.ts";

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
      ...(project.projectId ? { projectId: shortId(project.projectId) } : {}),
      ...(project.projectName ? { project: cleanLine(project.projectName) } : {}),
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

function describeVisibility(scope: BootstrapPayload["agentScope"]): string | undefined {
  if (!scope) return undefined;
  const { allowsGlobal, closedSpaceCount } = scope;
  if (allowsGlobal && closedSpaceCount === 0) return undefined;
  const closedSpaces =
    closedSpaceCount === 1 ? "1 Space" : closedSpaceCount > 1 ? `${closedSpaceCount} Spaces` : "";
  let what: string;
  if (!allowsGlobal && closedSpaces) {
    what = `Agents are switched off in ${closedSpaces} and outside of Spaces (no Intake or daily log)`;
  } else if (!allowsGlobal) {
    what = "Agents are switched off outside of Spaces (no Intake or daily log)";
  } else {
    what = `Agents are switched off in ${closedSpaces}`;
  }
  return `You see only part of this workspace: ${what}. Don't assume something doesn't exist if you can't see it.`;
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
  const [names, bootstrap, { summary }, executed, rejected, failed, weekly] = await Promise.all([
    Names.load(api),
    api.get<BootstrapPayload>("/api/bootstrap"),
    api.get<Today>("/api/today").catch(orIfOff<Today>({ summary: {} }, "today")),
    api
      .get<ProposalsPage>("/api/proposals", { status: "executed", limit: 25 })
      .catch(orIfOff<ProposalsPage>({ proposals: [] })),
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
  const recentApprovedWithChanges = executed.proposals
    .filter((proposal) => {
      const note =
        proposal.result && typeof proposal.result.changesNote === "string"
          ? proposal.result.changesNote
          : "";
      if (!note) return false;
      const decidedDay = toLocalTime(proposal.resolvedAt ?? proposal.createdAt)?.slice(0, 10);
      return Boolean(decidedDay && decidedDay >= cutoffDate);
    })
    .map((proposal) => ({
      id: shortId(proposal.id),
      title: cleanLine(proposal.title),
      from: cleanLine(agentName(proposal.requestedBy)),
      note: cleanText(String(proposal.result?.changesNote ?? "")),
      decidedAt: toLocalTime(proposal.resolvedAt ?? proposal.createdAt),
    }));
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
  const globalAccess =
    bootstrap.agentScope?.allowsGlobal && bootstrap.agentScope.globalLevel === "ask"
      ? "Outside of Spaces, you can read items and pages. Changes wait for the user."
      : undefined;
  return {
    date: formatBriefingDate(bootstrap.todayDateKey),
    visibility: describeVisibility(bootstrap.agentScope),
    access: globalAccess,
    answeredByUser: atMost(MAX_IN_BRIEFING, answeredEntries),
    waitingForUser: listWaitingForUser(summary.needsMeItems, summary.needsMeTotal),
    due: list(summary.dueItems, summary.dueTotal),
    today: list(summary.scheduledItems, summary.scheduledTotal),
    fromEarlier: list(summary.rolloverItems, summary.rolloverTotal),
    withAgents: listWithAgents(summary.waitingOnAgentItems, summary.waitingOnAgentTotal),
    upcomingProjects: (summary.upcomingProjects ?? []).map((project) => ({
      ...(project.projectId ? { projectId: shortId(project.projectId) } : {}),
      ...(project.projectName ? { project: cleanLine(project.projectName) } : {}),
      ...(project.projectStatus ? { status: project.projectStatus } : {}),
      space: cleanLine(project.spaceName),
      targetDate: project.targetDate,
      progress: describeProjectProgress(project.doneItems, project.totalItems) ?? undefined,
      openItems: project.openItems,
      dueAfterTarget: project.dueAfterTargetCount || undefined,
    })),
    weeklyReview: weekly && describeWeeklyReview(weekly.review, names),
    approvedWithChanges: atMost(MAX_RECENT_DECLINED_REQUESTS, recentApprovedWithChanges),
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
    spaces: names.spaces
      .filter(({ space }) => space.archivedAt === null)
      .map((space) => describeSpace(space, names)),
    archivedSpaces: names.spaces
      .filter(({ space }) => space.archivedAt !== null)
      .map(({ space }) => cleanLine(names.spaceName(space.id) ?? space.name)),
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
  const describeInSpace = (item: Item, counts: ItemCounts) => {
    const described = { ...describeItem(item, names, counts), space: undefined };
    return unreadAnswerIds.has(item.id)
      ? { ...described, waitingNote: undefined, unreadAnswer: true }
      : described;
  };
  const list = (items: readonly Item[], counts: ItemCounts) =>
    items.map((item) => describeInSpace(item, counts));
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
    projects: (overview.projects ?? []).map((entry) => ({
      id: shortId(entry.project.id),
      name: cleanLine(entry.project.name),
      kind: entry.project.kind,
      ...(entry.project.kind === "project" ? { status: entry.project.status } : {}),
      description: cleanText(entry.project.description),
      ...(entry.project.kind === "project"
        ? {
            targetDate: entry.project.targetDate ?? undefined,
            progress: describeProjectProgress(entry.doneItems, entry.totalItems) ?? undefined,
            dueAfterTarget: entry.dueAfterTargetCount || undefined,
          }
        : {}),
      openItems: entry.openItems,
      inProgress: entry.inProgressItems || undefined,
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
      ...describeInSpace(item, withAgents),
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
    ...(entry.targetThisWeek !== undefined && entry.targetThisWeek !== habit.targetPerWeek
      ? { daysThisWeekGoal: entry.targetThisWeek }
      : {}),
    ...(habit.dailyTarget !== null
      ? {
          dailyTarget: habit.dailyTarget,
          ...(habit.unit ? { unit: cleanLine(habit.unit) } : {}),
          amountToday: entry.valueToday ?? 0,
          amountThisWeek: entry.totalThisWeek ?? 0,
          amountLastWeek: entry.totalLastWeek ?? 0,
        }
      : {}),
    ...(entry.onBreak
      ? {
          onBreak: true,
          ...(entry.activeBreak?.to ? { breakUntil: entry.activeBreak.to } : {}),
        }
      : {}),
    doneToday: entry.completedToday,
    doneThisWeek: entry.completedThisWeek,
    weeksInARow: entry.weeksInARow || undefined,
    ...(rangeDays !== undefined
      ? {
          doneInRange: rangeDays.filter((day) => day.completed).length,
          days: rangeDays.map((day) => ({
            date: day.dateKey,
            ...(day.completed ? {} : { done: false }),
            ...(day.value != null ? { amount: day.value } : {}),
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

export async function findHabitId(
  api: AgentApi,
  names: Names,
  given: string,
  space?: string | null,
): Promise<string> {
  const spaceEntry = typeof space === "string" ? await names.findSpace(space) : undefined;
  const spaceId = space === null ? null : spaceEntry?.space.id;
  const { habits } = await api.get<{ habits: HabitWithProgress[] }>("/api/habits", { spaceId });

  const formatChoices = (entries: readonly HabitWithProgress[]) =>
    entries
      .map(({ habit }) => {
        const where = habit.spaceId ? (names.spaceName(habit.spaceId) ?? "a Space") : "No Space";
        return `${where} (${shortId(habit.id)})`;
      })
      .join(", ");

  const byId = habits.filter(({ habit }) => isId(habit.id, given));
  if (byId.length === 1 && byId[0]) return byId[0].habit.id;
  if (byId.length > 1) {
    throw new Error(
      `Several habits match "${given}": ${formatChoices(byId)}. Give more of the ID or the Space of the one you mean.`,
    );
  }

  const byName = habits.filter(({ habit }) => isNamed(habit.title, given));
  if (byName.length === 1 && byName[0]) return byName[0].habit.id;
  if (byName.length > 1) {
    throw new Error(
      `Several habits are called "${given}": ${formatChoices(byName)}. Give the Space or the ID of the one you mean.`,
    );
  }

  if (space === undefined) {
    await api.get<{ habits: HabitWithProgress[] }>("/api/habits", { match: given });
  }
  const where = spaceEntry
    ? ` in ${spaceEntry.space.name}`
    : space === null
      ? " outside of Spaces"
      : "";
  throw notFound(
    "habit",
    given,
    habits.map(({ habit }) => habit.title),
    where,
  );
}

export const logHabitInput = {
  habitId: name().describe("ID or title of the habit"),
  space: name().nullable().optional(),
  date: day().optional().describe("One day, such as 2026-12-30 (defaults to today)"),
  dates: z
    .preprocess(
      (given) => (typeof given === "string" ? [given] : given),
      z.array(day()).min(1, 'Give at least one date in "dates".').max(31),
    )
    .optional()
    .describe("Several days to log at once (up to 31), instead of a single date"),
  done: z
    .boolean()
    .optional()
    .describe("Whether the day is done (automatic when amount is set on a numeric habit)"),
  amount: z
    .number()
    .nonnegative()
    .max(1_000_000)
    .optional()
    .describe("Daily amount for numeric habits, such as 25 for 25 push-ups"),
  note: text(300).optional(),
};

export async function toLogHabitCommand(
  { habitId, space, date, dates, done, amount, note }: Input<typeof logHabitInput>,
  names: Names,
  api: AgentApi,
): Promise<Command> {
  if (date !== undefined && dates !== undefined) {
    throw new Error('Give either "date" or "dates", not both.');
  }
  if (dates !== undefined && dates.length === 0) {
    throw new Error('Give at least one date in "dates".');
  }
  if (done === undefined && amount === undefined && note === undefined) {
    throw new Error('Give "done", "amount", or "note" when logging a habit.');
  }
  const resolvedHabitId = await findHabitId(api, names, habitId, space);
  const uniqueDates = dates ? [...new Set(dates)].sort() : undefined;
  const dateKey = uniqueDates?.[0] ?? date ?? getLocalDateKey();
  return {
    commandId: "habits.log",
    payload: {
      habitId: resolvedHabitId,
      dateKey,
      ...(uniqueDates && uniqueDates.length > 1 ? { dateKeys: uniqueDates } : {}),
      ...(done !== undefined ? { completed: done } : {}),
      ...(amount !== undefined ? { value: amount } : {}),
      note,
    },
  };
}

export const logHabit = defineTool({
  name: "b4work_log_habit",
  title: "Tick a habit",
  about:
    "Checks off, unchecks, or logs a daily amount for a habit on one day (today by default) or several days at once, with an optional note.",
  effect: "changes",
  input: logHabitInput,
  async run(input, { api, changes }) {
    const names = await Names.load(api);
    const command = await toLogHabitCommand(input, names, api);
    const change = await changes.run<HabitEntry>(command);
    if (change.queued) {
      return { id: change.requestId, status: change.status, message: "Waits for approval." };
    }
    const payload = command.payload as {
      habitId: string;
      dateKey: string;
      dateKeys?: string[];
    };
    return {
      habitId: shortId(payload.habitId),
      ...(payload.dateKeys && payload.dateKeys.length > 1
        ? { dates: payload.dateKeys }
        : { date: payload.dateKey }),
      done: change.result.completed,
      ...(change.result.value !== null ? { amount: change.result.value } : {}),
      note: change.result.note || undefined,
      batchId: change.batchId,
    };
  },
});

const projectKind = () => z.enum(["list", "project"]);
const projectStatus = () => z.enum(["planned", "active", "paused", "done", "canceled"]);
const projectColor = () => z.string().regex(/^#[0-9a-f]{6}$/i, "Use a color such as #6366f1");

function describeProjectRecord(project: Project, names: Names) {
  const spaceName = names.spaceName(project.spaceId);
  return {
    id: shortId(project.id),
    name: cleanLine(project.name),
    slug: project.slug,
    space: spaceName ? cleanLine(spaceName) : undefined,
    kind: project.kind,
    ...(project.kind === "project" ? { status: project.status } : {}),
    description: cleanText(project.description),
    color: project.color,
    ...(project.kind === "project" ? { targetDate: project.targetDate ?? undefined } : {}),
    archived: project.archivedAt !== null || undefined,
    archivedAt: toLocalTime(project.archivedAt),
    version: project.version,
  };
}

function describeProjectEntry(entry: ProjectWithProgress, names: Names) {
  return {
    ...describeProjectRecord(entry.project, names),
    ...(entry.project.kind === "project"
      ? {
          progress: describeProjectProgress(entry.doneItems, entry.totalItems) ?? undefined,
          dueAfterTarget: entry.dueAfterTargetCount || undefined,
        }
      : {}),
    openItems: entry.openItems,
    inProgress: entry.inProgressItems || undefined,
  };
}

export const listProjects = defineTool({
  name: "b4work_list_projects",
  title: "List lists and projects",
  about:
    "Lists lists and tracked projects inside a Space (or across all Spaces you can see), with their kind ('list' or 'project'), status, target date, and progress.",
  effect: "reads",
  input: {
    space: name().optional().describe("Only lists and projects in this Space"),
    kind: projectKind().optional().describe("Filter by 'list' or 'project'"),
    includeArchived: z.boolean().optional().describe("Also archived lists and projects"),
    includeClosed: z
      .boolean()
      .optional()
      .describe("Include done and canceled projects (true by default)"),
  },
  async run({ space, kind, includeArchived, includeClosed }, { api }) {
    const names = await Names.load(api);
    const targets = space
      ? [await names.findSpace(space)]
      : names.spaces.filter((entry) => entry.space.archivedAt === null);
    const query = {
      kind,
      includeArchived: includeArchived ? true : undefined,
      includeClosed: includeClosed === false ? false : undefined,
    };
    const pages = await Promise.all(
      targets.map((entry) =>
        api.get<{ projects: ProjectWithProgress[] }>(
          path`/api/spaces/${entry.space.id}/projects`,
          query,
        ),
      ),
    );
    const projects = pages.flatMap((page) =>
      page.projects.map((entry) => {
        const described = describeProjectEntry(entry, names);
        return space ? { ...described, space: undefined } : described;
      }),
    );
    return {
      total: projects.length,
      projects,
    };
  },
});

export const createProject = defineTool({
  name: "b4work_create_project",
  title: "Add a list or project",
  about:
    "Adds a list or tracked project inside a Space. Pass kind: 'list' for a lightweight list or kind: 'project' (default) for a tracked project.",
  effect: "adds",
  input: {
    space: name().describe("Space that owns the list or project"),
    name: line(100),
    kind: projectKind().optional().describe("'list' or 'project' (defaults to 'project')"),
    description: z.string().max(2000).transform(cleanText).optional(),
    status: projectStatus().optional(),
    targetDate: day().optional().describe("Optional target date, YYYY-MM-DD"),
    color: projectColor().optional(),
  },
  async run({ space, ...values }, { api, changes }) {
    const names = await Names.load(api);
    const entry = await names.findSpace(space);
    const change = await changes.run<Project>({
      commandId: "projects.create",
      payload: { ...values, spaceId: entry.space.id },
    });
    if (change.queued) {
      return { id: change.requestId, status: change.status, message: "Waits for approval." };
    }
    return {
      ...describeProjectRecord(change.result, names),
      batchId: change.batchId,
    };
  },
});

export const updateProject = defineTool({
  name: "b4work_update_project",
  title: "Change a list or project",
  about:
    "Updates a list or project's name, kind ('list' or 'project' to promote/demote), description, status, target date, color, or archive state. Leave out what stays as it is; null clears targetDate.",
  effect: "changes",
  input: {
    project: name().describe("List or project name, slug, or ID"),
    space: name()
      .optional()
      .describe("Space name when several Spaces have a list or project with this name"),
    name: line(100).optional(),
    kind: projectKind()
      .optional()
      .describe("'project' to promote a list, or 'list' to convert back"),
    description: z.string().max(2000).transform(cleanText).optional(),
    status: projectStatus().optional(),
    targetDate: day().nullable().optional().describe("Target date (YYYY-MM-DD), or null to clear"),
    color: projectColor().optional(),
    archived: z.boolean().optional(),
    expectedVersion: version().optional(),
  },
  async run({ project, space, archived, ...values }, { api, changes }) {
    const names = await Names.load(api);
    const spaceEntry = space ? await names.findSpace(space) : undefined;
    const found = names.findProject(spaceEntry, project);
    const hasUpdate =
      archived !== undefined || Object.values(values).some((value) => value !== undefined);
    if (!hasUpdate) {
      throw new Error("Say what to change on the project.");
    }
    const change = await changes.run<Project>({
      commandId: "projects.update",
      payload: {
        ...values,
        ...(archived !== undefined
          ? { archivedAt: archived ? new Date().toISOString() : null }
          : {}),
        id: found.id,
      },
    });
    if (change.queued) {
      return { id: change.requestId, status: change.status, message: "Waits for approval." };
    }
    return {
      ...describeProjectRecord(change.result, names),
      batchId: change.batchId,
    };
  },
});

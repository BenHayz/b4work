import {
  BUILTIN_SMART_VIEW_BY_ID,
  type DoneItem,
  getLocalDateKey,
  isDateKey,
  type LaterReviewItem,
  type Page,
  readAgentLastSignAt,
  readAgentSilentLeftAt,
  readAgentStartedAt,
  resolveSmartViewFilterToListQuery,
  SILENT_AGENT_AFTER_MS,
  type StuckItem,
  shiftDateKey,
  type WeeklyReview,
  type WeeklyReviewQuery,
  type WriteWeeklyPageInput,
  type WrittenWeeklyPage,
} from "@b4work/contracts";
import { agentName } from "@b4work/contracts/agents";
import { describeWork } from "@b4work/contracts/metrics";
import { diffDateKeys } from "@b4work/contracts/recurrence";
import { daysOfWeek, daysOfWeekContaining, weeklyPageTitle } from "@b4work/contracts/weeklyReview";
import type { AgentSpaceScope, CoreContext, MutationOptions } from "./context.ts";
import { listCycles } from "./cycles.ts";
import { listDueItems } from "./deadlines.ts";
import { ensureDefaultSpace, getInboxList } from "./inbox.ts";
import { getLastChangeAt } from "./itemEvents.ts";
import { IS_OPEN_SQL, ITEM_COLUMNS_SQL } from "./itemSql.ts";
import { countItems, getActiveBlockerCounts, listItems } from "./items.ts";
import { type ItemRow, mapItemRow, mapPageRow, type PageRow } from "./mappers.ts";
import { summarizeDays } from "./metrics.ts";
import { isModuleEnabledForScope } from "./modules.ts";
import { assertPagesEnabledForScope, createPage, updatePage } from "./pages.ts";
import { toMarkdown } from "./plainText.ts";
import { listSpaces } from "./spaces.ts";

/** An item is stuck when nothing has happened to it for this many days. */
const STUCK_AFTER_DAYS = 7;
/** An item put off to Later comes back in the weekly review after four weeks. */
export const LATER_REVIEW_DAYS = 28;
/** Show only a few oldest Later items at a time so the review stays short and calm. */
export const MAX_LATER_REVIEW = 5;
const MAX_NEEDS_ME = 50;
const MAX_STUCK = 50;
const MAX_INTAKE = 10;

interface Week {
  from: string;
  to: string;
}

function isSpaceVisible(spaceId: string | null, agentSpaceScope?: AgentSpaceScope): boolean {
  if (!agentSpaceScope) return true;
  if (spaceId === null) return agentSpaceScope.allowsGlobal;
  return agentSpaceScope.allowedSpaceIds.includes(spaceId);
}

/** A look back on a week, and everything that needs a decision now. */
export function getWeeklyReview(
  ctx: CoreContext,
  query: WeeklyReviewQuery = {},
  options: { agentSpaceScope?: AgentSpaceScope } = {},
): WeeklyReview {
  ctx.assertModuleEnabled("today");
  const { agentSpaceScope } = options;
  const visible = (spaceId: string | null) => isSpaceVisible(spaceId, agentSpaceScope);
  const todayKey = query.date ?? ctx.todayDateKey();
  const week = query.weekStart
    ? daysOfWeekContaining(query.weekStart)
    : daysOfWeek(query.week ?? "this", todayKey);

  const needsMe = listItems(ctx, {
    waitingOn: "me",
    includeCompleted: false,
    urgentFirst: true,
    limit: MAX_NEEDS_ME,
    ...(agentSpaceScope ? { agentSpaceScope } : {}),
  });
  const needsMeTotal = countItems(ctx, {
    waitingOn: "me",
    includeCompleted: false,
    ...(agentSpaceScope ? { agentSpaceScope } : {}),
  });
  const inboxList = getInboxList(ctx);
  const inIntake = {
    intakeOnly: true,
    includeCompleted: false,
    ...(agentSpaceScope ? { agentSpaceScope } : {}),
  };
  const intake =
    ctx.isModuleEnabled("intake") && inboxList !== null && visible(inboxList.space.id)
      ? {
          items: listItems(ctx, { ...inIntake, limit: MAX_INTAKE }),
          total: countItems(ctx, inIntake),
        }
      : { items: [], total: 0 };
  const stuck = listStuckItems(ctx, todayKey, agentSpaceScope);
  const later = listOldLaterItems(ctx, todayKey, { agentSpaceScope });
  const untouchedBacklogCount = countUntouchedBacklogItems(ctx, todayKey, { agentSpaceScope });

  const listed = new Set(
    [
      ...needsMe,
      ...intake.items,
      ...stuck.items.map(({ item }) => item),
      ...later.items.map(({ item }) => item),
    ].map(({ id }) => id),
  );
  const dueSoon = listDueItems(ctx, todayKey, shiftDateKey(todayKey, 7)).filter(
    (item) => item.waitingOn !== "me" && !listed.has(item.id) && visible(item.spaceId),
  );
  const foundWeeklyPage = findWeeklyPage(ctx, week);
  const page =
    foundWeeklyPage &&
    isModuleEnabledForScope(ctx, "pages", foundWeeklyPage.spaceId) &&
    visible(foundWeeklyPage.spaceId)
      ? foundWeeklyPage
      : null;

  return {
    ...week,
    done: summarizeDays(ctx, { days: 7, dateKey: week.to, agentSpaceScope }),
    needsMe,
    needsMeTotal,
    intake,
    stuck,
    later,
    untouchedBacklogCount,
    dueSoon,
    dueSoonTotal: dueSoon.length,
    activeBlockerCounts: getActiveBlockerCounts(ctx, [...listed, ...dueSoon.map(({ id }) => id)]),
    cycles: listCycles(ctx, { dateKey: todayKey }).filter((cycle) => visible(cycle.spaceId)),
    page: page && { id: page.id, title: page.title },
  };
}

function toLocalDateKeySafe(moment: string): string {
  const raw: unknown = moment;
  if (isDateKey(raw)) return raw;
  const parsed = new Date(moment);
  if (Number.isNaN(parsed.getTime())) return moment.slice(0, 10);
  return getLocalDateKey(parsed);
}

function buildAgentScopeClause(agentSpaceScope?: AgentSpaceScope): {
  sql: string;
  params: string[];
} {
  if (!agentSpaceScope) return { sql: "", params: [] };
  const { allowsGlobal, allowedSpaceIds } = agentSpaceScope;
  if (!allowsGlobal && allowedSpaceIds.length === 0) {
    return { sql: "AND 1 = 0", params: [] };
  }
  if (allowsGlobal && allowedSpaceIds.length === 0) {
    return { sql: "AND i.space_id IS NULL", params: [] };
  }
  const placeholders = allowedSpaceIds.map(() => "?").join(", ");
  if (!allowsGlobal) {
    return { sql: `AND i.space_id IN (${placeholders})`, params: [...allowedSpaceIds] };
  }
  return {
    sql: `AND (i.space_id IS NULL OR i.space_id IN (${placeholders}))`,
    params: [...allowedSpaceIds],
  };
}

/**
 * Open, unscheduled items put off to Later whose effective timestamp (`laterReviewedOn` or
 * `waitingSince`, falling back to last change) is at least 28 days old, oldest first (up to 5).
 */
export function listOldLaterItems(
  ctx: CoreContext,
  todayKey: string,
  options: { agentSpaceScope?: AgentSpaceScope } = {},
): WeeklyReview["later"] {
  const scope = buildAgentScopeClause(options.agentSpaceScope);
  const rows = ctx.conn.db
    .prepare(
      `SELECT ${ITEM_COLUMNS_SQL}
       FROM items i
       LEFT JOIN spaces s ON s.id = i.space_id
       LEFT JOIN statuses st ON st.id = i.status_id
       WHERE i.deleted_at IS NULL
         AND i.archived_at IS NULL
         AND (i.space_id IS NULL OR (s.deleted_at IS NULL AND s.archived_at IS NULL))
         AND ${IS_OPEN_SQL}
         AND i.waiting_on = 'date'
         AND i.scheduled_for IS NULL
         ${scope.sql}`,
    )
    .all(...scope.params) as unknown as ItemRow[];

  const entries = rows
    .flatMap((row): Array<LaterReviewItem & { effectiveDay: string }> => {
      const item = mapItemRow(row);
      const putOffAt =
        typeof item.meta.waitingSince === "string" && item.meta.waitingSince.trim() !== ""
          ? item.meta.waitingSince
          : getLastChangeAt(ctx, item);
      const putOffDay = toLocalDateKeySafe(putOffAt);
      const reviewedRaw =
        typeof item.meta.laterReviewedOn === "string" && item.meta.laterReviewedOn.trim() !== ""
          ? item.meta.laterReviewedOn
          : null;
      const reviewedDay = reviewedRaw ? toLocalDateKeySafe(reviewedRaw) : null;
      const effectiveDay = reviewedDay && reviewedDay > putOffDay ? reviewedDay : putOffDay;
      if (diffDateKeys(effectiveDay, todayKey) < LATER_REVIEW_DAYS) return [];
      return [{ item, since: putOffAt, effectiveDay }];
    })
    .sort(
      (a, b) =>
        a.effectiveDay.localeCompare(b.effectiveDay) ||
        a.since.localeCompare(b.since) ||
        a.item.id.localeCompare(b.item.id),
    );

  return {
    items: entries.slice(0, MAX_LATER_REVIEW).map(({ item, since }) => ({ item, since })),
    total: entries.length,
  };
}

/** Count of open, unscheduled Later items waiting 28+ days for a fresh look. */
export function countOldLaterItems(
  ctx: CoreContext,
  todayKey: string,
  options: { agentSpaceScope?: AgentSpaceScope } = {},
): number {
  return listOldLaterItems(ctx, todayKey, options).total;
}

/** Count of open Backlog/Todo items (not in Later) matching the built-in Untouched view (90+ days). */
export function countUntouchedBacklogItems(
  ctx: CoreContext,
  todayKey: string,
  options: { agentSpaceScope?: AgentSpaceScope } = {},
): number {
  const untouchedView = BUILTIN_SMART_VIEW_BY_ID.get("builtin:untouched");
  if (!untouchedView) return 0;
  return countItems(ctx, {
    ...resolveSmartViewFilterToListQuery(untouchedView.filter, todayKey),
    ...(options.agentSpaceScope ? { agentSpaceScope: options.agentSpaceScope } : {}),
  });
}

/**
 * Open items that someone has started, or that are with an agent or someone else, and that nothing has
 * happened to for a week: no change, no comment, no focus time, and none to their subtasks either.
 * What is planned for another day only comes up then.
 */
function listStuckItems(
  ctx: CoreContext,
  todayKey: string,
  agentSpaceScope?: AgentSpaceScope,
): WeeklyReview["stuck"] {
  const rows = ctx.conn.db
    .prepare(
      `SELECT ${ITEM_COLUMNS_SQL}, st."group" AS status_group, MAX(
         COALESCE((
           SELECT MAX(c.created_at) FROM item_comments c
           WHERE c.item_id = i.id AND c.deleted_at IS NULL
         ), ''),
         COALESCE((
           SELECT MAX(f.updated_at) FROM focus_sessions f
           WHERE f.item_id = i.id AND f.deleted_at IS NULL
         ), ''),
         COALESCE((
           SELECT MAX(part.updated_at) FROM items part
           WHERE part.parent_id = i.id AND part.deleted_at IS NULL
         ), '')
       ) AS last_work
       FROM items i
       LEFT JOIN spaces s ON s.id = i.space_id
       LEFT JOIN statuses st ON st.id = i.status_id
       WHERE i.deleted_at IS NULL
         AND i.archived_at IS NULL
         AND (i.space_id IS NULL OR (s.deleted_at IS NULL AND s.archived_at IS NULL))
         AND ${IS_OPEN_SQL}
         AND (i.waiting_on IN ('agent', 'other')
           OR (i.waiting_on IS NULL AND st."group" = 'in_progress'))
         AND (
           i.scheduled_for IS NULL
           OR i.scheduled_for <= ?
           OR (i.waiting_on = 'agent' AND json_type(i.meta_json, '$.agentStartedAt') = 'text')
         )`,
    )
    .all(todayKey) as unknown as Array<
    ItemRow & { status_group: string | null; last_work: string }
  >;
  const isStuckSince = (moment: string) =>
    diffDateKeys(getLocalDateKey(new Date(moment)), todayKey) >= STUCK_AFTER_DAYS;
  const nowMs = Date.parse(ctx.nowIso());
  const isCustomDate = todayKey !== ctx.todayDateKey();
  const isAgentSilentAt = (moment: string) => {
    if (isCustomDate) {
      return diffDateKeys(getLocalDateKey(new Date(moment)), todayKey) >= 1;
    }
    const ms = Date.parse(moment);
    return Number.isFinite(ms) && nowMs - ms >= SILENT_AGENT_AFTER_MS;
  };
  const agentsAllowedCache = new Map<string | null, boolean>();
  const isAgentsEnabledInScope = (spaceId: string | null): boolean => {
    const cached = agentsAllowedCache.get(spaceId);
    if (cached !== undefined) return cached;
    const allowed = isModuleEnabledForScope(ctx, "agents", spaceId);
    agentsAllowedCache.set(spaceId, allowed);
    return allowed;
  };
  const items = rows
    .flatMap((row): StuckItem | [] => {
      const item = mapItemRow(row);
      if (!isSpaceVisible(item.spaceId, agentSpaceScope)) return [];
      const agentStartedAt = item.waitingOn === "agent" ? readAgentStartedAt(item.meta) : null;
      if (agentStartedAt !== null && isAgentsEnabledInScope(item.spaceId)) {
        // Respect "Leave as is" in Weekly review for a week
        const leftAsItIsOn =
          typeof item.meta.leftAsItIsOn === "string" && item.meta.leftAsItIsOn.trim() !== ""
            ? item.meta.leftAsItIsOn
            : null;
        if (
          leftAsItIsOn &&
          diffDateKeys(toLocalDateKeySafe(leftAsItIsOn), todayKey) < STUCK_AFTER_DAYS
        ) {
          return [];
        }
        const lastSign = readAgentLastSignAt(item.meta) ?? agentStartedAt;
        const leftWithAgent = readAgentSilentLeftAt(item.meta) !== null;
        const waitingSince =
          typeof item.meta.waitingSince === "string" && item.meta.waitingSince.trim() !== ""
            ? item.meta.waitingSince
            : null;
        // When a user answered a question and handed back (not "Leave it"), give the agent 24h to pick it up
        const effectiveSince =
          !leftWithAgent && waitingSince && waitingSince > lastSign ? waitingSince : lastSign;
        if (isAgentSilentAt(effectiveSince)) {
          return { item, lastChange: lastSign };
        }
        return [];
      }
      if (row.last_work && !isStuckSince(row.last_work)) return [];
      // Who undoes a decision about a stuck item wants to see it again
      const lastEdit = getLastChangeAt(ctx, item);
      const lastChange = lastEdit > row.last_work ? lastEdit : row.last_work;
      if (!isStuckSince(lastChange)) return [];
      if (item.waitingOn === "agent" && !isAgentsEnabledInScope(item.spaceId)) {
        // Nobody can see there that it is with an agent
        if (row.status_group !== "in_progress") return [];
        return { item: { ...item, waitingOn: null, waitingNote: null }, lastChange };
      }
      return { item, lastChange };
    })
    .sort((a, b) => a.lastChange.localeCompare(b.lastChange) || a.item.id.localeCompare(b.item.id));
  return { items: items.slice(0, MAX_STUCK), total: items.length };
}

// ---------------------------------------------------------------------------
// The page of a week
// ---------------------------------------------------------------------------

/** B4Work only ever changes what is between these two. Everything around it is from people. */
const SUMMARY = /<!-- b4work:weekly-summary:start\b.*?-->.*?<!-- b4work:weekly-summary:end -->/s;
const startOf = ({ from }: Week) => `<!-- b4work:weekly-summary:start ${from} -->`;
const END = "<!-- b4work:weekly-summary:end -->";

/** What the notes start with when B4Work makes the page by itself. */
const QUESTIONS = "- What went well?\n- What matters next week?";

/** Brings the page of a week up to date, or makes it, and adds what someone wrote about the week. */
export function writeWeeklyPage(
  ctx: CoreContext,
  { date, week = "this", weekStart, notes = "" }: WriteWeeklyPageInput,
  options: MutationOptions = {},
): WrittenWeeklyPage {
  ctx.assertModuleEnabled("today");
  const targetWeek = weekStart
    ? daysOfWeekContaining(weekStart)
    : daysOfWeek(week, date ?? ctx.todayDateKey());
  return savePage(ctx, targetWeek, notes.trim(), options);
}

/** Writes the page of the week that is over, and says what came of it. */
export function writeLastWeeksPage(ctx: CoreContext, options: MutationOptions = {}): string {
  if (!isPagesOn(ctx)) {
    return `Skipped, because Pages is ${ctx.isModuleEnabled("pages") ? "only on in some Spaces" : "off"}`;
  }
  const week = daysOfWeek("last", ctx.todayDateKey());
  const { total, habits } = summarizeDays(ctx, { days: 7, dateKey: week.to });
  const hasWork = describeWork(total).length > 0 || habits.some(({ daysDone }) => daysDone > 0);
  if (!hasWork && !findWeeklyPage(ctx, week)) return "Skipped, because nothing got done last week";

  const { page, outcome } = savePage(ctx, week, "", options);
  return outcome === "unchanged"
    ? `Nothing new for "${page.title}"`
    : `${outcome === "created" ? "Wrote" : "Updated"} "${page.title}"`;
}

function savePage(
  ctx: CoreContext,
  week: Week,
  notes: string,
  options: MutationOptions,
): WrittenWeeklyPage {
  return ctx.conn.transaction(() => {
    const summary = [startOf(week), ...describeWeek(ctx, week), END].join("\n");
    const page = findWeeklyPage(ctx, week);
    if (!page) {
      const targetSpace = ensureDefaultSpace(ctx);
      assertPagesEnabledForScope(ctx, targetSpace.id);
      const contentMd = `${summary}\n\n## Notes\n${notes || QUESTIONS}\n`;
      const title = weeklyPageTitle(week.from);
      return {
        page: createPage(ctx, { spaceId: targetSpace.id, kind: "doc", title, contentMd }, options),
        outcome: "created",
      };
    }
    assertPagesEnabledForScope(ctx, page.spaceId);
    // A function, because "$" has a meaning in the text of a replacement
    let contentMd = page.contentMd.replace(SUMMARY, () => summary);
    if (notes) {
      contentMd = contentMd.includes(`## Notes\n${QUESTIONS}`)
        ? contentMd.replace(QUESTIONS, () => notes)
        : `${contentMd.trimEnd()}\n\n${notes}\n`;
    }
    if (contentMd === page.contentMd) return { page, outcome: "unchanged" };
    return {
      page: updatePage(ctx, page.id, { contentMd, expectedVersion: page.version }, options),
      outcome: "updated",
    };
  });
}

/** The page has its week in the text, so that it can get another title. */
function findWeeklyPage(ctx: CoreContext, week: Week): Page | null {
  const title = weeklyPageTitle(week.from);
  const row = ctx.conn.db
    .prepare(
      `SELECT p.*
       FROM pages p
       JOIN spaces s ON s.id = p.space_id
       WHERE p.deleted_at IS NULL
         AND s.deleted_at IS NULL
         AND p.kind = 'doc'
         AND (p.title = ? OR instr(p.content_md, ?) > 0)
       ORDER BY p.title = ? DESC, p.created_at
       LIMIT 1`,
    )
    .get(title, startOf(week), title) as unknown as PageRow | undefined;
  return row ? mapPageRow(row) : null;
}

/** What got done in a week, in Markdown. */
function describeWeek(ctx: CoreContext, week: Week): string[] {
  const { total, doneItems, habits } = summarizeDays(ctx, { days: 7, dateKey: week.to });
  const cycles = listCycles(ctx, { dateKey: week.to, includeCompleted: true }).filter(
    ({ startDate, endDate }) => startDate <= week.to && endDate >= week.from,
  );
  const section = (heading: string, lines: string[]) =>
    lines.length > 0 ? ["", `## ${heading}`, ...lines] : [];
  return [
    describeWork(total).join(" · ") || "Nothing is finished.",
    ...section("Done", listDone(ctx, doneItems, total.itemsDone)),
    ...section(
      "Habits",
      habits.map(({ title, daysDone, daysPlanned }) => {
        if (daysPlanned === 0 && daysDone === 0) return `- **${toMarkdown(title)}:** on break`;
        if (daysPlanned === 0) {
          return `- **${toMarkdown(title)}:** ${daysDone} ${daysDone === 1 ? "day" : "days"}`;
        }
        return `- **${toMarkdown(title)}:** ${daysDone} of ${daysPlanned} days`;
      }),
    ),
    ...section(
      "Cycles",
      cycles.map(
        ({ spaceName, name, completedItems, totalItems, canceledItems, finishedSummary }) => {
          const parts: string[] = [];
          if (totalItems === 0 && !(canceledItems && canceledItems > 0)) {
            parts.push("no items");
          } else {
            if (totalItems > 0) parts.push(`${completedItems} of ${totalItems} done`);
            if (canceledItems && canceledItems > 0) parts.push(`${canceledItems} canceled`);
            if (finishedSummary && finishedSummary.movedItems > 0) {
              parts.push(
                finishedSummary.movedToCycleName
                  ? `${finishedSummary.movedItems} moved to ${finishedSummary.movedToCycleName}`
                  : finishedSummary.tookOut
                    ? `${finishedSummary.movedItems} taken out`
                    : `${finishedSummary.movedItems} moved on`,
              );
            }
          }
          return `- **${toMarkdown(`${spaceName} · ${name}`)}:** ${parts.join(" · ")}`;
        },
      ),
    ),
  ];
}

/** Finished items by Space, with the agents that finished them. */
function listDone(ctx: CoreContext, items: readonly DoneItem[], total: number): string[] {
  const lineOf = ({ title, parentTitle, agentId }: DoneItem) => {
    const label = parentTitle ? `${title} · ${parentTitle}` : title;
    return `- ${toMarkdown(label)}${agentId ? ` (${agentName(agentId)})` : ""}`;
  };
  const groups = listSpaces(ctx)
    .map((space) => ({
      name: toMarkdown(space.name),
      items: items.filter(({ spaceId }) => spaceId === space.id),
    }))
    .filter((group) => group.items.length > 0);
  const lines = groups.flatMap((group, i) => [
    ...(i > 0 ? [""] : []),
    `### ${group.name}`,
    ...group.items.map(lineOf),
  ]);
  return items.length < total ? [...lines, "", `And ${total - items.length} more.`] : lines;
}

/** Whether Pages can hold a weekly review page in the default Space. */
function isPagesOn(ctx: CoreContext): boolean {
  const inbox = getInboxList(ctx);
  const defaultSpaceId =
    inbox?.space.id ??
    listSpaces(ctx, { includeArchived: false }).find(
      (s) => s.slug === "personal" || s.name.trim().toLowerCase() === "personal",
    )?.id ??
    listSpaces(ctx, { includeArchived: false })[0]?.id ??
    null;
  return isModuleEnabledForScope(ctx, "pages", defaultSpaceId);
}

import {
  type DoneItem,
  type Page,
  type StuckItem,
  type WeeklyReview,
  type WeeklyReviewQuery,
  type WriteWeeklyPageInput,
  type WrittenWeeklyPage,
  getLocalDateKey,
  shiftDateKey,
} from "@b4work/contracts";
import { agentName } from "@b4work/contracts/agents";
import { describeWork } from "@b4work/contracts/metrics";
import { diffDateKeys } from "@b4work/contracts/recurrence";
import { daysOfWeek, weeklyPageTitle } from "@b4work/contracts/weeklyReview";
import type { AgentSpaceScope, CoreContext, MutationOptions } from "./context.ts";
import { listCycles } from "./cycles.ts";
import { listDueItems } from "./deadlines.ts";
import { getLastChangeAt } from "./itemEvents.ts";
import { IS_OPEN_SQL, ITEM_COLUMNS_SQL } from "./itemSql.ts";
import { countItems, getActiveBlockerCounts, listItems } from "./items.ts";
import { type ItemRow, type PageRow, mapItemRow, mapPageRow } from "./mappers.ts";
import { summarizeDays } from "./metrics.ts";
import { assertPagesEnabledForScope, createPage, updatePage } from "./pages.ts";
import { toMarkdown } from "./plainText.ts";
import { listSpaces } from "./spaces.ts";

/** An item is stuck when nothing has happened to it for this many days. */
const STUCK_AFTER_DAYS = 7;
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
  const week = daysOfWeek(query.week ?? "this", todayKey);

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
  const inIntake = {
    spaceId: null,
    type: "intake" as const,
    includeCompleted: false,
    ...(agentSpaceScope ? { agentSpaceScope } : {}),
  };
  const intake =
    ctx.isModuleEnabled("intake") && visible(null)
      ? {
          items: listItems(ctx, { ...inIntake, limit: MAX_INTAKE }),
          total: countItems(ctx, inIntake),
        }
      : { items: [], total: 0 };
  const stuck = listStuckItems(ctx, todayKey, agentSpaceScope);

  const listed = new Set(
    [...needsMe, ...intake.items, ...stuck.items.map(({ item }) => item)].map(({ id }) => id),
  );
  const dueSoon = listDueItems(ctx, todayKey, shiftDateKey(todayKey, 7)).filter(
    (item) => item.waitingOn !== "me" && !listed.has(item.id) && visible(item.spaceId),
  );
  const page = isPagesOn(ctx) && visible(null) ? findWeeklyPage(ctx, week) : null;

  return {
    ...week,
    done: summarizeDays(ctx, { days: 7, dateKey: week.to, agentSpaceScope }),
    needsMe,
    needsMeTotal,
    intake,
    stuck,
    dueSoon,
    dueSoonTotal: dueSoon.length,
    activeBlockerCounts: getActiveBlockerCounts(ctx, [...listed, ...dueSoon.map(({ id }) => id)]),
    cycles: listCycles(ctx, { dateKey: todayKey }).filter((cycle) => visible(cycle.spaceId)),
    page: page && { id: page.id, title: page.title },
  };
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
         AND s.deleted_at IS NULL
         AND ${IS_OPEN_SQL}
         AND (i.waiting_on IN ('agent', 'other')
           OR (i.waiting_on IS NULL AND st."group" = 'in_progress'))
         AND (i.scheduled_for IS NULL OR i.scheduled_for <= ?)`,
    )
    .all(todayKey) as unknown as Array<
    ItemRow & { status_group: string | null; last_work: string }
  >;
  const isStuckSince = (moment: string) =>
    diffDateKeys(getLocalDateKey(new Date(moment)), todayKey) >= STUCK_AFTER_DAYS;
  const items = rows
    .flatMap((row): StuckItem | [] => {
      if (row.last_work && !isStuckSince(row.last_work)) return [];
      const item = mapItemRow(row);
      if (!isSpaceVisible(item.spaceId, agentSpaceScope)) return [];
      // Who undoes a decision about a stuck item wants to see it again
      const lastEdit = getLastChangeAt(ctx, item);
      const lastChange = lastEdit > row.last_work ? lastEdit : row.last_work;
      if (!isStuckSince(lastChange)) return [];
      if (item.waitingOn === "agent" && !ctx.isModuleEnabled("agents", item.spaceId)) {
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
  { date, week = "this", notes = "" }: WriteWeeklyPageInput,
  options: MutationOptions = {},
): WrittenWeeklyPage {
  ctx.assertModuleEnabled("today");
  return savePage(ctx, daysOfWeek(week, date ?? ctx.todayDateKey()), notes.trim(), options);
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
  assertPagesEnabledForScope(ctx, null);
  return ctx.conn.transaction(() => {
    const summary = [startOf(week), ...describeWeek(ctx, week), END].join("\n");
    const page = findWeeklyPage(ctx, week);
    if (!page) {
      const contentMd = `${summary}\n\n## Notes\n${notes || QUESTIONS}\n`;
      const title = weeklyPageTitle(week.from);
      return {
        page: createPage(ctx, { spaceId: null, kind: "doc", title, contentMd }, options),
        outcome: "created",
      };
    }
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
      `SELECT *
       FROM pages
       WHERE deleted_at IS NULL
         AND space_id IS NULL
         AND kind = 'doc'
         AND (title = ? OR instr(content_md, ?) > 0)
       ORDER BY title = ? DESC, created_at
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
      habits.map(
        ({ title, daysDone, daysPlanned }) =>
          `- **${toMarkdown(title)}:** ${daysDone} of ${daysPlanned} days`,
      ),
    ),
    ...section(
      "Cycles",
      cycles.map(({ spaceName, name, completedItems, totalItems }) => {
        const progress = totalItems === 0 ? "no items" : `${completedItems} of ${totalItems} done`;
        return `- **${toMarkdown(`${spaceName} · ${name}`)}:** ${progress}`;
      }),
    ),
  ];
}

/** Finished items by Space, with the agents that finished them. */
function listDone(ctx: CoreContext, items: readonly DoneItem[], total: number): string[] {
  const lineOf = ({ title, parentTitle, agentId }: DoneItem) => {
    const label = parentTitle ? `${title} · ${parentTitle}` : title;
    return `- ${toMarkdown(label)}${agentId ? ` (${agentName(agentId)})` : ""}`;
  };
  const groups = [...listSpaces(ctx), null]
    .map((space) => ({
      name: space ? toMarkdown(space.name) : "No Space",
      items: items.filter(({ spaceId }) => spaceId === (space?.id ?? null)),
    }))
    .filter((group) => group.items.length > 0);
  const lines = items.every(({ spaceId }) => spaceId === null)
    ? items.map(lineOf)
    : groups.flatMap((group, i) => [
        ...(i > 0 ? [""] : []),
        `### ${group.name}`,
        ...group.items.map(lineOf),
      ]);
  return items.length < total ? [...lines, "", `And ${total - items.length} more.`] : lines;
}

/** Whether there can be pages that belong to no Space. */
function isPagesOn(ctx: CoreContext): boolean {
  return ctx
    .listEffectiveModules()
    .some(({ manifest, globalMode }) => manifest.id === "pages" && globalMode === "enabled");
}

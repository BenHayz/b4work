import {
  ASK_FIRST_SPACE_ACCESS_MESSAGE,
  agentAccessLevel,
  agentName,
  cleanLine,
  cleanText,
  describeProjectProgress,
  extractItemMentions,
  type FieldChange,
  formatItemMention,
  formatRepeatRuleDescription,
  formatScheduledWithTime,
  getLocalTime,
  type Item,
  type ItemBacklink,
  type ItemComment,
  type ItemTimelineEntry,
  isOpenProjectStatus,
  isProjectSpace,
  type LinkedPageSummary,
  type RepeatRule,
  readItemLinks,
  readItemStartTime,
  readOpenQuestions,
  readSpaceAgentInstructions,
  readSpaceTargetDate,
  rewriteItemMentions,
  type SpaceWithMeta,
  type SubtaskCount,
  type WaitingOn,
} from "@b4work/contracts";
import { itemStatusName, usesSpaceStatusesForSubtasks } from "@b4work/contracts/statuses";
import { formatInvitationLine, parseSpaceItemTemplates, readItemEmailMeta } from "@b4work/core";
import { getDefaultTimezoneSync, type TimezoneSync } from "../timezone.ts";
import type { AgentApi } from "./api.ts";
import { shortId } from "./ids.ts";
import { fieldsOf, isOn, type Names } from "./names.ts";

const MAX_RESOLVED_MENTIONS = 50;

/**
 * Loads live items referenced by `[Title](b4work://item/<id>)` or legacy `` `task:<prefix>` ``
 * mentions in `texts`, respecting the agent's Space access via `api`.
 */
export async function resolveMentionedItems(
  api: AgentApi,
  texts: readonly string[],
): Promise<ReadonlyMap<string, Item>> {
  const prefixes = new Set<string>();
  for (const text of texts) {
    if (!text) continue;
    for (const mention of extractItemMentions(text)) {
      prefixes.add(mention.normalizedId);
      if (prefixes.size >= MAX_RESOLVED_MENTIONS) break;
    }
    if (prefixes.size >= MAX_RESOLVED_MENTIONS) break;
  }
  if (prefixes.size === 0) return new Map();

  const resolved = new Map<string, Item>();
  await Promise.all(
    Array.from(prefixes, async (idPrefix) => {
      try {
        const { items } = await api.get<{ items: Item[] }>("/api/items", {
          idPrefix,
          includeCompleted: true,
          includeArchived: true,
          limit: 1,
        });
        if (items[0]) resolved.set(idPrefix, items[0]);
      } catch {
        // Leave unresolved if unreadable or disallowed for this agent
      }
    }),
  );
  return resolved;
}

/**
 * Presents item mentions to agents with their live titles: legacy `` `task:<prefix>` `` becomes
 * `[Live Title](b4work://item/<shortId>)`, and readable mentions refresh stale titles when known.
 */
export function expandItemMentionsForAgent(
  text: string,
  mentionedItems: ReadonlyMap<string, Item>,
): string {
  if (!text || mentionedItems.size === 0) return text;
  return rewriteItemMentions(text, (mention) => {
    const item = mentionedItems.get(mention.normalizedId);
    if (!item) return null;
    const id = mention.kind === "legacy" ? shortId(item.id) : mention.id;
    return formatItemMention(cleanLine(item.title), id);
  }).content;
}

/**
 * Strips invisible, bidi-reordering, and unsafe control characters from every string value (and
 * object key) before returning data to an agent, so even pre-existing database rows can't hide
 * text from the user.
 */
export function cleanForAgent(value: unknown): unknown {
  if (typeof value === "string") return cleanText(value);
  if (Array.isArray(value)) return value.map(cleanForAgent);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, part]) => [cleanLine(key), cleanForAgent(part)]),
  );
}

function cleanOptionalLine(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  return cleanLine(value) || undefined;
}

/**
 * Leaves out everything that is empty. Agents pay for each word that they read, and most fields of
 * an item have no value.
 */
export function withoutEmpty(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutEmpty);
  if (value === null || typeof value !== "object") return value;
  const entries = Object.entries(value).map(([key, part]) => [key, withoutEmpty(part)] as const);
  return Object.fromEntries(entries.filter(([, part]) => !isEmpty(part)));
}

function isEmpty(value: unknown): boolean {
  if (value === undefined || value === null || value === "") return true;
  return typeof value === "object" && Object.keys(value).length === 0;
}

/** The start of a long list, and how much more there is (honoring true totals when pre-sliced). */
export function atMost<T>(
  limit: number,
  list: readonly T[],
  total?: number,
  moreHint?: string,
): Array<T | string> {
  const actualTotal = Math.max(list.length, total ?? list.length);
  const shown = list.slice(0, limit);
  const remaining = actualTotal - shown.length;
  if (remaining <= 0) return [...shown];
  return [...shown, moreHint ? `and ${remaining} more, ${moreHint}` : `and ${remaining} more`];
}

const WEEKDAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

/** "2026-12-26, Saturday" so agents know which day of the week today is. */
export function formatBriefingDate(dateKey: string): string {
  const weekday = WEEKDAYS[new Date(`${dateKey}T12:00:00Z`).getUTCDay()];
  return weekday ? `${dateKey}, ${weekday}` : dateKey;
}

/** In the user's time zone, so that "today" means the same to an agent as to the user. */
export function toLocalTime(
  timestamp: string | null,
  timezoneSync: TimezoneSync = getDefaultTimezoneSync(),
): string | undefined {
  if (!timestamp) return undefined;
  timezoneSync.syncIfDue();
  return getLocalTime(new Date(timestamp));
}

/** Agents call the person that they work for "the user". To B4Work, that is "me". */
export const WAITING_ON = {
  me: "user",
  agent: "agent",
  other: "other",
  date: "later",
} as const satisfies Record<WaitingOn, string>;

function describeRepeatRule(rule: RepeatRule) {
  return {
    inWords: formatRepeatRuleDescription(rule),
    frequency: rule.frequency,
    interval: rule.interval === 1 ? undefined : rule.interval,
    from: rule.from === "scheduled" ? undefined : rule.from,
    weekdays: rule.weekdays,
    monthWeekday: rule.monthWeekday,
    monthLastDay: rule.monthLastDay || undefined,
    until: rule.until,
    count: rule.count,
    breaks: rule.breaks,
  };
}

function describeFields(item: Item, names: Names): Record<string, unknown> {
  const fields = fieldsOf(names.space(item.spaceId));
  return Object.fromEntries(
    fields.map(({ key, label }) => {
      const value = item.fields[key];
      return [cleanLine(label), typeof value === "string" ? cleanText(value) : value];
    }),
  );
}

export interface ItemCounts {
  subtaskCounts?: Record<string, SubtaskCount>;
  activeBlockerCounts?: Record<string, number>;
  focusMinutes?: number;
}

function describeEmailProvenance(item: Item, includeText: boolean) {
  const email = readItemEmailMeta(item);
  if (!email) return undefined;
  if (!includeText) {
    return {
      from: cleanLine(email.from),
      approvedSender: email.approvedSender,
    };
  }
  return {
    from: cleanLine(email.from),
    approvedSender: email.approvedSender,
    wrote: email.wrote ? cleanText(email.wrote) : undefined,
    forwarded: email.forwarded ? cleanText(email.forwarded) : undefined,
    ...(email.hasForwardedFollowup ? { hasForwardedFollowup: true } : {}),
    invitation: email.invitation
      ? {
          date: email.invitation.dateKey,
          text: cleanLine(formatInvitationLine(email.invitation)),
        }
      : undefined,
  };
}

/** An item in a list. */
export function describeItem(
  item: Item,
  names: Names,
  counts: ItemCounts = {},
  options: { includeEmailText?: boolean } = {},
) {
  const subtasks = counts.subtaskCounts?.[item.id];
  const openQuestions = readOpenQuestions(item);
  const startTime = readItemStartTime(item.meta);
  return {
    id: shortId(item.id),
    title: cleanLine(item.title),
    intake: item.type === "intake" || undefined,
    // From an email or another service. Someone else may have written part or all of it
    fromOutside: item.source === "sense" || undefined,
    email: describeEmailProvenance(item, Boolean(options.includeEmailText)),
    space: cleanOptionalLine(names.spaceName(item.spaceId)),
    project: cleanOptionalLine(names.projectName(item.projectId ?? null)),
    status: cleanOptionalLine(
      itemStatusName(item, names.status(item.statusId), {
        fullSubtaskStatuses: usesSpaceStatusesForSubtasks(names.space(item.spaceId)?.space),
      }),
    ),
    priority: item.priority === "none" ? undefined : item.priority,
    waitingOn: item.waitingOn && WAITING_ON[item.waitingOn],
    waitingNote: cleanOptionalLine(item.waitingNote),
    openQuestions:
      openQuestions.length > 1
        ? openQuestions.map(({ question, answers }) => ({
            question: cleanLine(question),
            ...(answers.length > 0
              ? {
                  answers: answers.map(({ text, isRecommended }) =>
                    isRecommended ? `${cleanLine(text)} (Recommended)` : cleanLine(text),
                  ),
                }
              : {}),
          }))
        : undefined,
    agentRef: cleanOptionalLine(item.agentRef),
    scheduledFor: formatScheduledWithTime(item.scheduledFor, startTime),
    ...(startTime && !item.scheduledFor ? { startTime } : {}),
    daySlot: item.daySlot,
    dueOn: item.dueAt?.slice(0, 10),
    estimatedMinutes: item.estimatedMinutes,
    focusMinutes: counts.focusMinutes || undefined,
    repeatRule: item.repeatRule && describeRepeatRule(item.repeatRule),
    labels: names.labelNames(item.labelIds).map(cleanLine),
    cycle: cleanOptionalLine(names.cycleName(item.cycleId)),
    parentId: item.parentId && shortId(item.parentId),
    partOf: cleanOptionalLine(item.parentTitle),
    fields: describeFields(item, names),
    subtasks: subtasks && { done: subtasks.completed, total: subtasks.total },
    openBlockers: counts.activeBlockerCounts?.[item.id] || undefined,
    hasDescription: cleanText(item.description).trim() !== "" || undefined,
    completedAt: toLocalTime(item.completedAt),
    archived: item.archivedAt !== null || undefined,
    archivedAt: toLocalTime(item.archivedAt),
  };
}

/** What `GET /api/items/:id` answers. */
export interface ItemDetail {
  item: Item;
  parent: Item | null;
  subtasks: Item[];
  blockedBy: Item[];
  hiddenOpenBlockers?: number;
  blocking: Item[];
  /** The newest ones, the last one last. */
  comments: ItemComment[];
  hasMoreComments: boolean;
  linkedPages: LinkedPageSummary[];
}

/** Everything about one item. */
export function describeItemDetail(
  detail: ItemDetail,
  names: Names,
  options: {
    mentionedItems?: ReadonlyMap<string, Item>;
    mentionedIn?: readonly ItemBacklink[];
    focusMinutes?: number;
  } = {},
) {
  const { item, parent } = detail;
  const {
    hasDescription: _,
    parentId: __,
    partOf: ___,
    ...facts
  } = describeItem(item, names, { focusMinutes: options.focusMinutes }, { includeEmailText: true });
  const expand = (text: string) =>
    options.mentionedItems ? expandItemMentionsForAgent(text, options.mentionedItems) : text;

  const describeRelated = (related: Item) => {
    const { space, ...rest } = describeItem(related, names);
    return { ...rest, space: related.spaceId === item.spaceId ? undefined : space };
  };
  return {
    ...facts,
    description: cleanText(expand(item.description)),
    links: [
      ...(typeof item.meta.url === "string" ? [{ url: cleanLine(item.meta.url) }] : []),
      ...readItemLinks(item.meta).map(({ url, title }) => ({
        url: cleanLine(url),
        title: cleanOptionalLine(title),
      })),
    ],
    parent: parent && { id: shortId(parent.id), title: cleanLine(parent.title) },
    subtasks: detail.subtasks.map((subtask) => {
      const { parentId: _parent, partOf: _partOf, ...rest } = describeRelated(subtask);
      return rest;
    }),
    blockedBy: detail.blockedBy.map(describeRelated),
    blockedByHiddenItems:
      detail.hiddenOpenBlockers && detail.hiddenOpenBlockers > 0
        ? detail.hiddenOpenBlockers === 1
          ? "Blocked by an item that agents can't see"
          : `Blocked by ${detail.hiddenOpenBlockers} items that agents can't see`
        : undefined,
    blocking: detail.blocking.map(describeRelated),
    pages: detail.linkedPages.map(({ id, title }) => ({
      id: shortId(id),
      title: cleanLine(title),
    })),
    mentionedIn: options.mentionedIn?.map(({ entityType, id, title }) => ({
      kind: entityType,
      id: shortId(id),
      title: cleanLine(title),
    })),
    comments: detail.comments.map((comment) => describeComment(comment, options.mentionedItems)),
    olderCommentsLeftOut: detail.hasMoreComments || undefined,
    nextCommentsBefore:
      detail.hasMoreComments && detail.comments[0] ? shortId(detail.comments[0].id) : undefined,
    version: item.version,
    createdAt: toLocalTime(item.createdAt),
    updatedAt: toLocalTime(item.updatedAt),
  };
}

function describeAuthor({ actorType, actorId }: { actorType: string; actorId: string }): string {
  if (actorType === "user") return "user";
  if (actorType === "agent") return agentName(actorId);
  // Later emails of the same conversation are comments. Someone else wrote them
  return actorId === "email" ? "email" : "B4Work";
}

export function describeComment(comment: ItemComment, mentionedItems?: ReadonlyMap<string, Item>) {
  return {
    id: shortId(comment.id),
    from: cleanLine(describeAuthor(comment)),
    kind: comment.kind === "note" ? undefined : comment.kind,
    at: toLocalTime(comment.createdAt),
    editedAt: comment.editedAt ? toLocalTime(comment.editedAt) : undefined,
    text: cleanText(
      mentionedItems ? expandItemMentionsForAgent(comment.body, mentionedItems) : comment.body,
    ),
  };
}

function describeChange({ field, label, before, after }: FieldChange): string {
  if (
    before === null &&
    after !== null &&
    (label === "Adds" || /^\d+ places? changed,/.test(after))
  ) {
    return `${label}: ${after}`;
  }
  const say = (value: string | null) => {
    if (value === null) return "nothing";
    return field === "waitingOn" && value === "Me" ? "The user" : value;
  };
  return `${label}: ${say(before)} → ${say(after)}`;
}

/** What happened to an item. Its comments are not part of it, because they are listed anyway. */
export function describeHistory(entries: readonly ItemTimelineEntry[]) {
  return entries.flatMap((entry) => {
    if (entry.entryType === "comment") return [];
    const changes = entry.changes.map(describeChange);
    return {
      by: cleanLine(describeAuthor(entry)),
      at: toLocalTime(entry.createdAt),
      text: cleanText(changes.length > 0 ? changes.join("; ") : entry.summary),
      undone: entry.isUndone || undefined,
      redacted: entry.redacted || undefined,
    };
  });
}

/** What an agent has to know about a Space to work in it. */
export function describeSpace(entry: SpaceWithMeta, names: Names) {
  const { space, statuses } = entry;
  const agentsMod = entry.modules.find((mod) => mod.manifest.id === "agents");
  const access = agentAccessLevel(agentsMod);
  const targetDate = isProjectSpace(space) ? readSpaceTargetDate(space.settings) : null;
  const doneItems = entry.doneItemCount ?? 0;
  const totalItems = entry.itemCount + doneItems;
  const progress =
    targetDate !== null || doneItems > 0
      ? (describeProjectProgress(doneItems, totalItems) ?? undefined)
      : undefined;
  return {
    name: cleanOptionalLine(names.spaceName(space.id)),
    description: cleanText(space.description),
    archived: space.archivedAt !== null || undefined,
    archivedAt: toLocalTime(space.archivedAt),
    access: access === "ask" ? ASK_FIRST_SPACE_ACCESS_MESSAGE : undefined,
    instructions: isOn(entry, "agents") ? readSpaceAgentInstructions(space.settings) : null,
    targetDate: targetDate ?? undefined,
    progress,
    openItems: entry.itemCount,
    statuses: statuses.map(({ name }) => cleanLine(name)),
    labels: names.labels
      .filter(({ spaceId }) => spaceId === space.id)
      .map(({ name }) => cleanLine(name)),
    templates: parseSpaceItemTemplates(space.settings).map(({ name }) => cleanLine(name)),
    cycles: names.cycles
      .filter(({ spaceId, status }) => spaceId === space.id && status !== "completed")
      .map(({ name }) => cleanLine(name)),
    projects: (entry.projects ?? [])
      .filter(
        (project) =>
          project.archivedAt === null &&
          (project.kind === "list" || isOpenProjectStatus(project.status)),
      )
      .map((project) => ({
        id: shortId(project.id),
        name: cleanLine(project.name),
        kind: project.kind,
        ...(project.kind === "project"
          ? {
              status: project.status,
              targetDate: project.targetDate ?? undefined,
              progress: describeProjectProgress(project.doneItems, project.totalItems) ?? undefined,
            }
          : {}),
        openItems: project.openItems,
      })),
    hasRepository: entry.hasRepo || undefined,
  };
}

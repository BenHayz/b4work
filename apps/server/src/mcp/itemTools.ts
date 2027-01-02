import {
  BUILTIN_SMART_VIEWS,
  type CreateItemsPlanResult,
  cleanLine,
  cleanText,
  formatBulkEndedRepeatNote,
  formatSingleEndedRepeatNote,
  type Item,
  type ItemBacklinksResponse,
  type ItemFocusSummary,
  type ItemTimelineEntry,
  MAX_DATE_KEY,
  type ModuleId,
  type SearchResult,
  type SmartView,
  type StatusGroup,
} from "@b4work/contracts";
import { STATUS_KINDS } from "@b4work/contracts/statuses";
import { z } from "zod";
import { type AgentApi, orIfOff, path, type Query } from "./api.ts";
import {
  describeHistory,
  describeItem,
  describeItemDetail,
  expandItemMentionsForAgent,
  type ItemCounts,
  type ItemDetail,
  resolveMentionedItems,
} from "./describe.ts";
import { findItemId, shortId } from "./ids.ts";
import {
  createItemInput,
  priority,
  toCreateCommand,
  toUpdateCommands,
  toWaitingOn,
  updateItemInput,
  waitingOn,
} from "./itemInput.ts";
import { isNamed, Names, notFound } from "./names.ts";
import { formatTextEditFeedback } from "./pageTools.ts";
import {
  day,
  defineTool,
  type Input,
  itemId,
  line,
  listOf,
  name,
  type Tool,
  text,
} from "./tool.ts";

type ItemPage = ItemCounts & { items: Item[]; total: number; subtaskTotal?: number };

const filters = {
  space: name().nullable().optional().describe("null: items without a Space"),
  view: name().optional().describe("A saved view, which has its own filters"),
  status: listOf(name(), 20, { min: 1 })
    .optional()
    .describe(
      "Stage names (top-level items only, unless parentId or includeSubtasks is set), or kinds: backlog, todo, in_progress, done, canceled",
    ),
  priority: listOf(priority(), 5, { min: 1 }).optional(),
  label: listOf(name(), 20, { min: 1 }).optional(),
  list: name()
    .nullable()
    .optional()
    .describe('List name or ID in the Space, or "none" / null for items without a list'),
  cycle: name().nullable().optional(),
  waitingOn: listOf(z.enum([...waitingOn().options, "nobody"]), 5, { min: 1 }).optional(),
  intake: z.boolean().optional().describe("true: only what is in Intake; false: leave out Intake"),
  from: day().optional().describe("Planned or due on this day or later"),
  to: day().optional().describe("Planned or due on this day or before"),
  dueFrom: day().optional(),
  dueTo: day().optional(),
  completedFrom: day().optional(),
  completedTo: day().optional(),
  unscheduled: z
    .boolean()
    .optional()
    .describe("true: only without a day; false: only with a planned day"),
  blocked: z.boolean().optional().describe("Whether other open items have to be done first"),
  parentId: name().optional().describe("Only subtasks of this item"),
  topLevelOnly: z.boolean().optional().describe("Without subtasks"),
  includeSubtasks: z
    .boolean()
    .optional()
    .describe("Include subtasks even when filtering by a Space stage name"),
  includeCompleted: z.boolean().optional().describe("Also done and canceled ones"),
  archived: z
    .union([z.boolean(), z.enum(["also"])])
    .optional()
    .describe(
      'false (default): not archived; true: only archived; "also": both (includes done/canceled unless includeCompleted is false). With completedFrom or completedTo, archived items are included unless you pass false',
    ),
  includeDescriptions: z.boolean().optional(),
  limit: z.number().int().min(1).max(200).optional().describe("50 unless you say otherwise"),
  offset: z.number().int().min(0).max(1_000_000).optional(),
};

function statusGroupOf(given: string): StatusGroup | undefined {
  return STATUS_KINDS.find((kind) => isNamed(kind.group, given) || isNamed(kind.name, given))
    ?.group;
}

function globalLabelIds(names: Names, given: readonly string[]): string[] {
  const labels = names.labelsFor(undefined);
  return given.flatMap((wanted) => {
    const found = labels.filter(({ name }) => isNamed(name, wanted));
    if (found.length > 0) return found.map(({ id }) => id);
    throw notFound(
      "label",
      wanted,
      labels.map(({ name }) => name),
      " for items without a Space",
    );
  });
}

async function toQuery(input: Input<typeof filters>, names: Names, api: AgentApi): Promise<Query> {
  if (input.topLevelOnly && input.includeSubtasks) {
    throw new Error("Choose either topLevelOnly or includeSubtasks, not both.");
  }
  const noSpace = input.space === null;
  const space = input.space ? await names.findSpace(input.space) : undefined;
  if (noSpace && input.cycle) {
    throw new Error("Items without a Space have no cycles.");
  }
  if (noSpace && input.list && input.list.trim().toLowerCase() !== "none") {
    throw new Error("Items without a Space have no lists.");
  }

  let statusId: string[] | undefined;
  let statusGroup: StatusGroup[] | undefined;
  let hasStageStatusFilter = false;
  if (input.status && input.status.length > 0) {
    if (noSpace) {
      const groups: StatusGroup[] = [];
      for (const wanted of input.status) {
        const kind = statusGroupOf(wanted);
        if (kind !== "todo" && kind !== "done") {
          throw new Error('Items without a Space only support "todo" and "done" statuses.');
        }
        groups.push(kind);
      }
      statusGroup = [...new Set(groups)];
    } else {
      const scopedStatuses = (space ? [space] : names.spaces).flatMap((entry) => entry.statuses);
      const parsedKinds = input.status.map((wanted) => statusGroupOf(wanted));
      const allGenericKinds = parsedKinds.every((kind, index) => {
        if (!kind) return false;
        const wanted = input.status?.[index] ?? "";
        return !scopedStatuses.some((st) => isNamed(st.name, wanted) && st.group !== kind);
      });
      if (allGenericKinds) {
        statusGroup = [...new Set(parsedKinds as StatusGroup[])];
      } else {
        statusId = names.statusIds(space, input.status);
        hasStageStatusFilter = input.status.some((wanted) => !names.isStatusKind(wanted));
      }
    }
  }

  const excludeSubtasks =
    input.topLevelOnly ||
    (hasStageStatusFilter && input.parentId === undefined && input.includeSubtasks !== true);
  const hasCompletedRange = Boolean(input.completedFrom || input.completedTo);
  const archivedMode: "exclude" | "only" | "include" =
    input.archived === true
      ? "only"
      : input.archived === "also" || (input.archived === undefined && hasCompletedRange)
        ? "include"
        : "exclude";
  const wantsClosed = Boolean(
    hasCompletedRange ||
      archivedMode !== "exclude" ||
      statusGroup?.some((group) => group === "done" || group === "canceled") ||
      statusId?.some((id) => ["done", "canceled"].includes(names.status(id)?.group ?? "")),
  );
  const { from, to } = input;
  const listId =
    input.list === undefined
      ? undefined
      : input.list === null || input.list.trim().toLowerCase() === "none"
        ? null
        : names.findList(space, input.list).id;
  const labelId =
    input.label && input.label.length > 0
      ? noSpace
        ? globalLabelIds(names, input.label)
        : names.labelIds(space, input.label)
      : undefined;
  return {
    spaceId: noSpace ? null : space?.space.id,
    listId,
    statusId,
    statusGroup,
    priority: input.priority,
    labelId,
    cycleId: input.cycle ? names.findCycle(space, input.cycle).id : input.cycle,
    waitingOn: input.waitingOn?.map((who) => (who === "nobody" ? "none" : toWaitingOn(who))),
    intake: input.intake === true ? true : undefined,
    excludeIntake: input.intake === false ? true : undefined,
    // Only with both days does B4Work count the due date too
    scheduledFrom: from ?? (to && "1970-01-01"),
    scheduledTo: to ?? (from && MAX_DATE_KEY),
    dueAfter: input.dueFrom,
    dueBefore: input.dueTo,
    completedFrom: input.completedFrom,
    completedTo: input.completedTo,
    unscheduled: input.unscheduled,
    blockedOnly: input.blocked === true || undefined,
    unblockedOnly: input.blocked === false || undefined,
    parentId: input.parentId && (await findItemId(api, input.parentId)),
    topLevelOnly: excludeSubtasks || undefined,
    includeArchived: archivedMode === "include" || undefined,
    archivedOnly: archivedMode === "only" || undefined,
    includeCompleted: input.includeCompleted ?? wantsClosed,
    openFirst: true,
  };
}

async function findViewId(api: AgentApi, given: string): Promise<string> {
  const { smartViews } = await api.get<{ smartViews: SmartView[] }>("/api/smart-views");
  const views = [...smartViews, ...BUILTIN_SMART_VIEWS];
  const view = views.find(({ id, name }) => id === given || isNamed(name, given));
  if (view) return view.id;
  throw notFound(
    "view",
    given,
    views.map(({ name }) => name),
  );
}

export const listItems = defineTool({
  name: "b4work_list_items",
  title: "List items",
  about:
    "Lists items that match all filters. Of a list of values, one has to match. Leaves out done, canceled and archived items unless you ask for them (completedFrom and completedTo include archived items too).",
  effect: "reads",
  input: filters,
  async run({ view, limit = 50, offset = 0, includeDescriptions, ...input }, { api }) {
    const others = Object.entries(input).filter(([, value]) => value !== undefined);
    if (view !== undefined && others.length > 0) {
      throw new Error(`A view has its own filters. Leave out ${others.map(([key]) => key)}.`);
    }
    const names = await Names.load(api);
    let page: ItemPage;
    let archivedCheck: ItemPage | undefined;
    if (view === undefined) {
      const query = await toQuery(input, names, api);
      const shouldCheckAlsoArchived =
        Boolean(input.completedFrom || input.completedTo) && input.archived === false;
      [page, archivedCheck] = await Promise.all([
        api.get<ItemPage>("/api/items", { ...query, limit, offset }),
        shouldCheckAlsoArchived
          ? api.get<ItemPage>("/api/items", {
              ...query,
              includeArchived: undefined,
              archivedOnly: true,
              limit: 1,
              offset: 0,
            })
          : Promise.resolve(undefined),
      ]);
    } else {
      page = await api.get<ItemPage>(path`/api/smart-views/${await findViewId(api, view)}/items`, {
        limit,
        offset,
      });
    }
    const next = offset + page.items.length;
    const mentionedItems = includeDescriptions
      ? await resolveMentionedItems(
          api,
          page.items.map((item) => item.description),
        )
      : undefined;
    const subtaskCount =
      page.subtaskTotal ?? page.items.filter((item) => item.parentId !== null).length;
    return {
      total: page.total,
      alsoArchived: archivedCheck && archivedCheck.total > 0 ? archivedCheck.total : undefined,
      subtasks: subtaskCount || undefined,
      items: page.items.map((item) => {
        const { space, hasDescription, ...rest } = describeItem(item, names, page, {
          includeEmailText: Boolean(includeDescriptions),
        });
        return {
          ...rest,
          space: input.space ? undefined : space,
          ...(includeDescriptions
            ? {
                description: cleanText(
                  mentionedItems
                    ? expandItemMentionsForAgent(item.description, mentionedItems)
                    : item.description,
                ),
              }
            : { hasDescription }),
        };
      }),
      nextOffset: next < page.total ? next : undefined,
    };
  },
});

interface SearchHit {
  kind: "item" | "page" | "habit";
  id: string;
  title: string;
  parentId?: string;
  partOf?: string;
  space?: string;
  date?: string;
  done?: boolean;
  archived?: boolean;
  spaceArchived?: boolean;
  text?: string;
}

export function createSearch(isModuleOn: (moduleId: ModuleId) => boolean): Tool {
  const withHabits = isModuleOn("habits");
  const kinds = withHabits ? (["item", "page", "habit"] as const) : (["item", "page"] as const);
  return defineTool({
    name: "b4work_search",
    title: "Search",
    about: withHabits
      ? "Finds items (including archived ones, listed last), comments, pages, habits and habit daily notes by the words in them."
      : "Finds items (including archived ones, listed last), comments and pages by the words in them.",
    effect: "reads",
    input: {
      query: line(200),
      space: name().nullable().optional().describe("null: only outside of Spaces"),
      kind: z.enum(kinds).optional(),
      onlyOpen: z.boolean().optional().describe("Without done, canceled and archived items"),
      limit: z.number().int().min(1).max(100).optional().describe("20 unless you say otherwise"),
      offset: z.number().int().min(0).max(1_000_000).optional(),
    },
    async run({ query, space, kind, onlyOpen, limit = 20, offset = 0 }, { api }) {
      const names = await Names.load(api);
      const spaceEntry = space ? await names.findSpace(space) : undefined;
      const spaceId = spaceEntry ? spaceEntry.space.id : space;
      const searchRes = await api.get<{
        results: SearchResult[];
        total?: number;
        hasMore?: boolean;
        inTrash?: number;
      }>("/api/search", {
        q: query,
        spaceId,
        entityType: kind,
        status: onlyOpen ? "open" : undefined,
        includeArchived: !onlyOpen,
        archivedLast: true,
        includeTrashCount: true,
        limit,
        offset,
      });

      const results: SearchHit[] = searchRes.results.map((result) => {
        const spaceName = names.spaceName(result.spaceId);
        return {
          kind: result.entityType,
          id: shortId(result.id),
          title: cleanLine(result.title),
          parentId: result.parentId ? shortId(result.parentId) : undefined,
          partOf: result.parentTitle ? cleanLine(result.parentTitle) : undefined,
          space: spaceName ? cleanLine(spaceName) : undefined,
          date: result.dateKey ?? undefined,
          done: result.completed || undefined,
          archived: result.archived || undefined,
          spaceArchived: result.spaceArchived || undefined,
          text: result.snippet ? cleanText(result.snippet) : undefined,
        };
      });

      const total = searchRes.total ?? results.length;
      const next = offset + results.length;
      const hasMore = searchRes.hasMore ?? (results.length > 0 && next < total);
      const inTrash = searchRes.inTrash ?? 0;
      return {
        found: total,
        results,
        nextOffset: hasMore ? next : undefined,
        ...(total === 0 && inTrash > 0 ? { inTrash } : {}),
      };
    },
  });
}

const MAX_MENTIONED_IN = 50;

/** Everything about one item, as `b4work_get_item` and `b4work_start_work` answer it. */
export async function readItem(api: AgentApi, id: string, names: Names, commentsBefore?: string) {
  const [detail, backlinks, focus] = await Promise.all([
    api.get<ItemDetail>(path`/api/items/${id}`, commentsBefore ? { commentsBefore } : undefined),
    api.get<ItemBacklinksResponse>(path`/api/items/${id}/backlinks`),
    api
      .get<{ summary: ItemFocusSummary }>(path`/api/focus/item/${id}`)
      .catch(orIfOff<{ summary: ItemFocusSummary } | null>(null, "today")),
  ]);
  const mentionedItems = await resolveMentionedItems(api, [
    detail.item.description,
    ...detail.comments.map((comment) => comment.body),
  ]);
  return describeItemDetail(detail, names, {
    mentionedItems,
    mentionedIn: backlinks.backlinks.slice(0, MAX_MENTIONED_IN),
    focusMinutes: focus?.summary.totalMinutes,
  });
}

export const getItem = defineTool({
  name: "b4work_get_item",
  title: "Read an item",
  about: "Reads an item with its description, comments, subtasks, links and pages.",
  effect: "reads",
  input: {
    itemId: itemId(),
    history: z.boolean().optional().describe("Also who changed what, and when"),
    commentsBefore: name()
      .optional()
      .describe(
        "Comment ID to read older comments before (pass nextCommentsBefore or a comment's id)",
      ),
  },
  async run(input, { api }) {
    const id = await findItemId(api, input.itemId);
    const [item, timeline] = await Promise.all([
      Names.load(api).then((names) => readItem(api, id, names, input.commentsBefore)),
      input.history
        ? api.get<{ entries: ItemTimelineEntry[] }>(path`/api/items/${id}/timeline`, { limit: 50 })
        : undefined,
    ]);
    return { ...item, history: timeline && describeHistory(timeline.entries) };
  },
});

/** What a template or a copy makes. */
interface WithSubtasks {
  item: Item;
  subtasks: Item[];
  truncatedSubtaskCount?: number;
}

export const createItem = defineTool({
  name: "b4work_create_item",
  title: "Add an item",
  about:
    "Adds one item (optionally with `subtasks`), or an ordered list of related items via `items` (up to 25 total including subtasks; use `b4work_propose_action` for plans or larger batches up to 200). Items in `items` can reference each other by `key` in `blockedBy`. Without a Space or a day an item goes to Intake.",
  effect: "adds",
  input: createItemInput(25),
  async run(input, { api, changes }) {
    const names = await Names.load(api);
    const command = await toCreateCommand(input, names, api, 25);
    const change = await changes.run<Item | WithSubtasks | CreateItemsPlanResult>(command);
    if (change.queued) {
      return {
        id: change.requestId,
        status: change.status,
        message: "Waits for approval.",
      };
    }
    const { result, batchId } = change;
    const firstSpaceId =
      "id" in result
        ? result.spaceId
        : "totalCount" in result
          ? result.items[0]?.spaceId
          : result.item.spaceId;
    const describeNames =
      (firstSpaceId && !names.space(firstSpaceId)) || (!names.inboxListId && !input.space)
        ? await Names.load(api)
        : names;
    if ("id" in result) return { ...describeItem(result, describeNames), batchId };
    if ("totalCount" in result) {
      if (input.items === undefined && result.items.length === 1 && result.items[0]) {
        return {
          ...describeItem(result.items[0], describeNames),
          subtasks: result.subtasks.map(({ id, title }) => ({ id: shortId(id), title })),
          batchId,
        };
      }
      const subtasksByParent = new Map<string, Item[]>();
      for (const sub of result.subtasks) {
        if (!sub.parentId) continue;
        const list = subtasksByParent.get(sub.parentId) ?? [];
        list.push(sub);
        subtasksByParent.set(sub.parentId, list);
      }
      const keyById = new Map<string, string>(
        Object.entries(result.createdByKey).map(([k, id]) => [id, k]),
      );
      const explicitKeys = new Set<string>(
        (input.items ?? []).flatMap((item) => [
          ...(item.key ? [item.key] : []),
          ...(item.subtasks ?? []).flatMap((s) => (typeof s === "object" && s.key ? [s.key] : [])),
        ]),
      );
      return {
        created: result.totalCount,
        items: result.items.map((item) => {
          const k = keyById.get(item.id);
          const subs = subtasksByParent.get(item.id) ?? [];
          return {
            ...(k && explicitKeys.has(k) ? { key: k } : {}),
            ...describeItem(item, describeNames),
            ...(subs.length > 0
              ? {
                  subtasks: subs.map((s) => {
                    const sk = keyById.get(s.id);
                    return {
                      ...(sk && explicitKeys.has(sk) ? { key: sk } : {}),
                      id: shortId(s.id),
                      title: cleanLine(s.title),
                    };
                  }),
                }
              : {}),
          };
        }),
        batchId,
      };
    }
    return {
      ...describeItem(result.item, describeNames),
      subtasks: result.subtasks.map(({ id, title }) => ({ id: shortId(id), title })),
      subtasksLeftOut: result.truncatedSubtaskCount || undefined,
      batchId,
    };
  },
});

export const updateItem = defineTool({
  name: "b4work_update_item",
  title: "Change items",
  about:
    "Changes one item, or up to 25 in the same way. Leave out what stays as it is; null empties a field. Use find and replaceWith to edit part of a description. To report progress, add a comment instead of changing the description.",
  effect: "changes",
  input: updateItemInput(25),
  async run(input, { api, changes }) {
    const names = await Names.load(api);
    const commands = await toUpdateCommands(input, names, api);
    let batchId: string | undefined;
    let updated = 0;
    let endedRepeatCount = 0;
    const queuedRequestIds: string[] = [];
    for (const command of commands) {
      const change = await changes.run<Item | { updatedCount: number; endedRepeatCount?: number }>(
        command,
      );
      if (change.queued) {
        queuedRequestIds.push(change.requestId);
        continue;
      }
      batchId = change.batchId;
      if ("id" in change.result) {
        const effects = change.effects;
        const singleNote = effects ? formatSingleEndedRepeatNote(effects) : null;
        const note = effects?.lastOccurrence
          ? "That was the last time."
          : singleNote
            ? `${singleNote.replace(/\.$/, "")}; no next occurrence was made.`
            : undefined;
        return {
          ...describeItem(change.result, names),
          ...formatTextEditFeedback(effects?.textEdit),
          ...(effects?.endedRepeat ? { endedRepeat: true } : {}),
          ...((effects?.endedRepeatCount ?? 0) > 1
            ? { endedRepeatCount: effects?.endedRepeatCount }
            : !effects?.endedRepeat && (effects?.endedRepeatCount ?? 0) > 0
              ? { endedRepeatCount: effects?.endedRepeatCount }
              : {}),
          ...(effects?.lastOccurrence ? { lastOccurrence: true } : {}),
          ...(note ? { note } : {}),
          batchId,
        };
      }
      updated += change.result.updatedCount;
      endedRepeatCount += change.result.endedRepeatCount ?? 0;
    }
    if (updated === 0 && queuedRequestIds.length > 0) {
      return queuedRequestIds.length === 1
        ? { id: queuedRequestIds[0], status: "waiting", message: "Waits for approval." }
        : { requestIds: queuedRequestIds, status: "waiting", message: "Waits for approval." };
    }
    const bulkNote = formatBulkEndedRepeatNote(endedRepeatCount, updated);
    return {
      updated,
      ...(endedRepeatCount > 0 ? { endedRepeatCount } : {}),
      ...(bulkNote ? { note: `${bulkNote.replace(/\.$/, "")}; no next occurrence was made.` } : {}),
      ...(queuedRequestIds.length > 0
        ? { waitingApproval: queuedRequestIds, status: "waiting" }
        : {}),
      batchId,
    };
  },
});

export const addComment = defineTool({
  name: "b4work_add_comment",
  title: "Comment on an item",
  about: "Adds a comment to an item, such as progress, a finding or a decision.",
  effect: "adds",
  input: {
    itemId: itemId(),
    text: text(4000).describe("Markdown. [Title](b4work://item/<id>) links to an item"),
  },
  async run(input, { api, changes }) {
    const payload = { itemId: await findItemId(api, input.itemId), body: input.text };
    const change = await changes.run({ commandId: "items.add_comment", payload });
    if (change.queued) {
      return { id: change.requestId, status: change.status, message: "Waits for approval." };
    }
    return { added: true, batchId: change.batchId };
  },
});

export const undoBatch = defineTool({
  name: "b4work_undo_batch",
  title: "Undo your changes",
  about:
    "Undoes your last changes. Changes that you make in one go share a batchId, and are undone together.",
  effect: "changes",
  input: { batchId: name().optional().describe("For earlier changes, from the answer to them") },
  run: ({ batchId }, { changes }) => changes.undo(batchId),
});

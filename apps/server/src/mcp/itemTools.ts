import {
  BUILTIN_SMART_VIEWS,
  type CreateItemsPlanResult,
  cleanLine,
  cleanText,
  formatBulkEndedRepeatNote,
  formatSingleEndedRepeatNote,
  type HabitWithProgress,
  type Item,
  type ItemBacklinksResponse,
  type ItemFocusSummary,
  type ItemTimelineEntry,
  type ModuleId,
  type SearchResult,
  type SmartView,
} from "@b4work/contracts";
import { fitOf, hasWords, searchWords } from "@b4work/contracts/searchWords";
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
import { findItemId, isId, shortId } from "./ids.ts";
import {
  createItemInput,
  priority,
  toCreateCommand,
  toUpdateCommands,
  toWaitingOn,
  updateItemInput,
  waitingOn,
} from "./itemInput.ts";
import { isNamed, isOn, Names, notFound } from "./names.ts";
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
  status: listOf(name(), 20)
    .optional()
    .describe(
      "Stage names (top-level items only, unless parentId or includeSubtasks is set), or kinds: backlog, todo, in_progress, done, canceled",
    ),
  priority: listOf(priority(), 5).optional(),
  label: listOf(name(), 20).optional(),
  cycle: name().nullable().optional(),
  waitingOn: listOf(z.enum([...waitingOn().options, "nobody"]), 5).optional(),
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
  offset: z.number().int().min(0).optional(),
};

async function toQuery(input: Input<typeof filters>, names: Names, api: AgentApi): Promise<Query> {
  if (input.topLevelOnly && input.includeSubtasks) {
    throw new Error("Choose either topLevelOnly or includeSubtasks, not both.");
  }
  const space = input.space ? await names.findSpace(input.space) : undefined;
  const statusId = input.status && names.statusIds(space, input.status);
  const hasStageStatusFilter = Boolean(input.status?.some((wanted) => !names.isStatusKind(wanted)));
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
      statusId?.some((id) => ["done", "canceled"].includes(names.status(id)?.group ?? "")),
  );
  const { from, to } = input;
  return {
    spaceId: input.space === null ? null : space?.space.id,
    statusId,
    priority: input.priority,
    labelId: input.label && names.labelIds(space, input.label),
    cycleId: input.cycle ? names.findCycle(space, input.cycle).id : input.cycle,
    waitingOn: input.waitingOn?.map((who) => (who === "nobody" ? "none" : toWaitingOn(who))),
    type: input.intake === true ? "intake" : undefined,
    excludeType: input.intake === false ? "intake" : undefined,
    // Only with both days does B4Work count the due date too
    scheduledFrom: from ?? (to && "1970-01-01"),
    scheduledTo: to ?? (from && "2999-12-31"),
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
      ? "Finds items (including archived ones, listed last), comments, pages and habits by the words in them."
      : "Finds items (including archived ones, listed last), comments and pages by the words in them.",
    effect: "reads",
    input: {
      query: line(200),
      space: name().nullable().optional().describe("null: only outside of Spaces"),
      kind: z.enum(kinds).optional(),
      onlyOpen: z.boolean().optional().describe("Without done, canceled and archived items"),
      limit: z.number().int().min(1).max(100).optional().describe("20 unless you say otherwise"),
      offset: z.number().int().min(0).optional(),
    },
    async run({ query, space, kind, onlyOpen, limit = 20, offset = 0 }, { api }) {
      const names = await Names.load(api);
      const spaceEntry = space ? await names.findSpace(space) : undefined;
      const spaceId = spaceEntry ? spaceEntry.space.id : space;
      const wantsSearch = kind !== "habit";
      const wantsHabits =
        withHabits &&
        (kind === "habit" || (kind === undefined && !onlyOpen)) &&
        !(spaceEntry && !isOn(spaceEntry, "habits") && kind !== "habit");

      const toItemAndPageEntry = (result: SearchResult) => {
        const spaceName = names.spaceName(result.spaceId);
        const hit: SearchHit = {
          kind: result.entityType,
          id: shortId(result.id),
          title: cleanLine(result.title),
          parentId: result.parentId ? shortId(result.parentId) : undefined,
          partOf: result.parentTitle ? cleanLine(result.parentTitle) : undefined,
          space: spaceName ? cleanLine(spaceName) : undefined,
          done: result.completed || undefined,
          archived: result.archived || undefined,
          spaceArchived: result.spaceArchived || undefined,
          text: result.snippet ? cleanText(result.snippet) : undefined,
        };
        return { hit, exactId: isId(result.id, query) };
      };

      const fetchSearchPage = (pageOffset: number, pageLimit: number) =>
        api.get<{ results: SearchResult[]; total?: number; inTrash?: number }>("/api/search", {
          q: query,
          spaceId,
          entityType: kind === "item" || kind === "page" ? kind : undefined,
          status: onlyOpen ? "open" : undefined,
          includeArchived: true,
          archivedLast: true,
          includeTrashCount: true,
          limit: pageLimit,
          offset: pageOffset,
        });

      const [searchRes, habitsRes] = await Promise.all([
        wantsSearch
          ? fetchSearchPage(offset, limit)
          : Promise.resolve({
              results: [] as SearchResult[],
              total: 0,
              inTrash: undefined as number | undefined,
            }),
        wantsHabits
          ? api
              .get<{ habits: HabitWithProgress[] }>("/api/habits", { spaceId })
              .catch(orIfOff<{ habits: HabitWithProgress[] }>({ habits: [] }, "habits"))
          : Promise.resolve({ habits: [] as HabitWithProgress[] }),
      ]);

      const words = searchWords(query);
      const habitEntries = habitsRes.habits
        .filter(({ habit }) => {
          if (isId(habit.id, query)) return true;
          if (words.length === 0) return false;
          return hasWords(`${habit.title} ${habit.description}`, words);
        })
        .map(({ habit }) => {
          const spaceName = names.spaceName(habit.spaceId);
          const hit: SearchHit = {
            kind: "habit",
            id: shortId(habit.id),
            title: cleanLine(habit.title),
            space: spaceName ? cleanLine(spaceName) : undefined,
            text:
              habit.description && !hasWords(habit.title, words)
                ? cleanText(habit.description)
                : undefined,
          };
          return { hit, exactId: isId(habit.id, query) };
        });

      const searchTotal = searchRes.total ?? searchRes.results.length;
      const total = searchTotal + habitEntries.length;
      let results: SearchHit[];

      if (!wantsSearch) {
        results = habitEntries.slice(offset, offset + limit).map(({ hit }) => hit);
      } else if (habitEntries.length === 0) {
        results = searchRes.results.map((result) => toItemAndPageEntry(result).hit);
      } else if (offset + limit <= 100) {
        const mergedSearch = offset > 0 ? await fetchSearchPage(0, offset + limit) : searchRes;
        const itemAndPageEntries = mergedSearch.results.map(toItemAndPageEntry);
        results = [...itemAndPageEntries, ...habitEntries]
          .map((entry, index) => ({
            ...entry,
            index,
            archived: entry.hit.archived || entry.hit.spaceArchived ? 1 : 0,
            rank: entry.exactId ? -1 : fitOf(entry.hit.title, query),
          }))
          .sort(
            (a, b) =>
              Number(b.exactId) - Number(a.exactId) ||
              a.archived - b.archived ||
              a.rank - b.rank ||
              a.index - b.index,
          )
          .slice(offset, offset + limit)
          .map(({ hit }) => hit);
      } else {
        const shifted = await fetchSearchPage(Math.max(0, offset - habitEntries.length), limit);
        results = shifted.results.map((result) => toItemAndPageEntry(result).hit);
      }

      const next = offset + results.length;
      const inTrash = searchRes.inTrash ?? 0;
      return {
        found: total,
        results,
        nextOffset: next < total ? next : undefined,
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
    if ("id" in result) return { ...describeItem(result, names), batchId };
    if ("totalCount" in result) {
      if (input.items === undefined && result.items.length === 1 && result.items[0]) {
        return {
          ...describeItem(result.items[0], names),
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
            ...describeItem(item, names),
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
      ...describeItem(result.item, names),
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

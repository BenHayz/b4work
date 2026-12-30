import { randomUUID } from "node:crypto";
import type {
  AddSampleResult,
  CreateItemInput,
  Cycle,
  FieldDefinition,
  Habit,
  Item,
  KeptSampleEntry,
  Label,
  ModuleId,
  Page,
  RemoveSampleResult,
  SampleState,
  Space,
  SpaceList,
  SpaceSavedView,
  StatusGroup,
  UpdateSpaceInput,
} from "@b4work/contracts";
import { readItemLinks, readSavedViews } from "@b4work/contracts";
import { shiftDateKey } from "@b4work/contracts/date";
import { readAppState, writeAppState } from "./appState.ts";
import { type CoreContext, type MutationOptions, SAMPLE_ACTOR } from "./context.ts";
import { createCycle, deleteCycle, getCycle } from "./cycles.ts";
import { B4WorkError } from "./errors.ts";
import { createHabit, deleteHabit, getHabit, logHabit } from "./habits.ts";
import { createItem, deleteItem, getItem, updateItem } from "./items.ts";
import { createLabel, deleteLabel, getLabel } from "./labels.ts";
import { countActiveListsInSpace, deleteList, getList } from "./lists.ts";
import { deepEqual, REVERSIBLE_ACTIONS, safeJsonParse } from "./mappers.ts";
import { createPage, deletePage, getPage } from "./pages.ts";
import { listSmartViews } from "./smartViews.ts";
import {
  createFieldDefinition,
  createSpace,
  deleteFieldDefinition,
  deleteSpace,
  getFieldDefinition,
  getSpace,
  listSpaces,
  parseSpaceItemTemplates,
  updateSpace,
} from "./spaces.ts";
import { isUndone } from "./undoState.ts";

const STATE_KEY = "sample";

const SPACE_NAME = "Sample Project";
const DESCRIPTION = "An example to look around in. You can remove it at any time.";
const AGENT_INSTRUCTIONS = "This is a sample project. Do not work on its items.";
const SAVED_VIEW_ID = "sample-quick-wins";

function assertHumanActor(options: MutationOptions): void {
  if (options.actor && options.actor.type !== "user") {
    throw new B4WorkError("FORBIDDEN", "Only a human user can add or remove the sample project");
  }
}

/**
 * Adds a small project to look around in, with something in every module that is on. The history
 * remembers which batch made it, which is how `findSample` knows later what belongs to it.
 */
export function addSample(ctx: CoreContext, options: MutationOptions = {}): AddSampleResult {
  assertHumanActor(options);
  return ctx.conn.transaction(() => {
    if (findSample(ctx)) {
      throw new B4WorkError("CONFLICT", "The sample project is already there");
    }
    const batchId = randomUUID();
    const opts: MutationOptions = { actor: SAMPLE_ACTOR, batchId };
    writeAppState(ctx, STATE_KEY, { batchId, removedBatchId: null });

    const today = ctx.todayDateKey();
    const day = (offset: number) => shiftDateKey(today, offset);
    const due = (offset: number) => `${day(offset)}T23:59:59.000Z`;
    const globallyOn = new Set(
      ctx
        .listEffectiveModules()
        .filter((m) => m.effectiveEnabled)
        .map((m) => m.manifest.id),
    );

    const { space, statuses } = createSpace(
      ctx,
      { name: SPACE_NAME, description: DESCRIPTION, color: "#0ea5e9", template: "project" },
      opts,
    );
    const isOn = (moduleId: ModuleId) => ctx.isModuleEnabled(moduleId, space.id);

    const label = (name: string, color: string) =>
      createLabel(ctx, { spaceId: space.id, name, color }, opts).id;
    const design = label("Design", "#8b5cf6");
    const quickWin = label("Quick win", "#10b981");
    const quickWins: SpaceSavedView = {
      id: SAVED_VIEW_ID,
      name: "Quick wins",
      filterText: "",
      statusIds: [],
      statusGroups: [],
      priorities: [],
      waitingOn: [],
      labelIds: [quickWin],
      noLabel: false,
      listIds: [],
      cycleIds: [],
      planned: [],
      dueWindows: [],
      estimates: [],
      createdWindow: "any",
      updatedWindow: "any",
      completedWindow: "any",
      blockedState: "all",
      showCompleted: false,
      sortKey: "priority",
      sortAsc: true,
    };
    updateSpace(
      ctx,
      space.id,
      { settings: { agentInstructions: AGENT_INSTRUCTIONS, savedViews: [quickWins] } },
      opts,
    );

    const sizeKey = isOn("custom_fields")
      ? createFieldDefinition(
          ctx,
          {
            spaceId: space.id,
            label: "Size",
            type: "select",
            options: ["Small", "Medium", "Large"],
          },
          opts,
        ).key
      : null;
    const size = (value: string) => (sizeKey ? { [sizeKey]: value } : {});

    const cycleId = isOn("cycles")
      ? createCycle(
          ctx,
          {
            spaceId: space.id,
            name: "First version",
            description: "What has to be ready before the website goes online.",
            startDate: day(-3),
            endDate: day(10),
            status: "active",
          },
          opts,
        ).id
      : null;

    if (isOn("pages")) {
      createPage(
        ctx,
        {
          spaceId: space.id,
          title: "Launch checklist",
          contentMd: [
            "What has to be ready before the website goes online:",
            "",
            "- [x] A name and a web address",
            "- [ ] Text and photos for the homepage",
            "- [ ] Opening hours that are easy to find",
            "- [ ] Tried out on a phone",
            "",
            "> [!TIP]",
            "> Type `/` for headings, lists and tables, or `[[` to link to another page or an item.",
          ].join("\n"),
        },
        opts,
      );
    }

    const add = (title: string, group: StatusGroup, details: Partial<CreateItemInput> = {}) =>
      createItem(
        ctx,
        {
          spaceId: space.id,
          title,
          statusId: statuses.find((status) => status.group === group)?.id,
          ...details,
        },
        opts,
      );
    const homepage = add("Write the text for the homepage", "in_progress", {
      description: [
        "Short enough to read while waiting in line.",
        "",
        "- [x] Look at the websites of other bakeries",
        "- [ ] Write a first version",
        "- [ ] Let someone else read it",
        ...(isOn("pages") ? ["", "See also [[Launch checklist]]."] : []),
      ].join("\n"),
      priority: "high",
      scheduledFor: today,
      daySlot: "morning",
      estimatedMinutes: 45,
      cycleId,
      fields: size("Medium"),
    });
    add("Say what makes the bakery special", "done", { parentId: homepage.id });
    add("List the opening hours", "todo", { parentId: homepage.id });
    add("Choose photos of the bread", "todo", {
      priority: "medium",
      labelIds: [design],
      scheduledFor: today,
      daySlot: "afternoon",
      estimatedMinutes: 30,
      cycleId,
      fields: size("Medium"),
    });
    add("Renew the web address", "todo", {
      priority: "high",
      labelIds: [quickWin],
      dueAt: due(2),
      fields: size("Small"),
    });
    add("Get a price for new menus", "in_progress", {
      labelIds: [design],
      waitingOn: "other",
      waitingNote: "The print shop is working on an offer",
      fields: size("Small"),
    });
    if (isOn("agents")) {
      const question = "Should they be at the top of every page, or on a page of their own?";
      const options = ["At the top of every page (Recommended)", "On a page of their own"];
      add("Compare two ways to show the opening hours", "in_progress", {
        priority: "medium",
        labelIds: [design],
        waitingOn: "me",
        waitingNote: question,
        meta: { answers: { to: question, options } },
        source: "agent",
        cycleId,
        fields: size("Small"),
      });
    }
    add("Put the website online", "backlog", {
      priority: "urgent",
      blockedByIds: [homepage.id],
      dueAt: due(9),
      cycleId,
      fields: size("Large"),
    });
    add("Ask three customers what they think", "backlog", {
      labelIds: [quickWin],
      fields: size("Small"),
    });
    add("Pick a name for the website", "done", { cycleId, fields: size("Small") });

    if (globallyOn.has("intake")) {
      const capture = (title: string, details: Partial<CreateItemInput> = {}) =>
        createItem(ctx, { title, ...details }, opts);
      capture("Idea: a recipe of the month");
      capture("Find out what flour costs elsewhere");
      capture("Learn the keyboard shortcuts (press ? to see them)", { waitingOn: "date" });
    }

    if (globallyOn.has("habits")) {
      const habit = (title: string, color: string, daysAgo: number[]) => {
        const { id } = createHabit(ctx, { title, color, targetPerWeek: 5 }, opts);
        for (const ago of daysAgo) {
          logHabit(ctx, { habitId: id, dateKey: day(-ago), completed: true }, opts);
        }
      };
      habit("Plan the day", "#10b981", [1, 2, 4, 5, 7, 8, 9, 11, 12]);
      habit("Go for a walk", "#3b82f6", [2, 3, 6, 8, 10, 13]);
    }

    return { batchId, spaceSlug: space.slug };
  });
}

interface StoredSampleState {
  batchId?: string;
  removedBatchId?: string | null;
}

interface CreatedSampleRow {
  type: string;
  id: string;
  patch_after_json: string | null;
}

interface EntityEventRow {
  seq: number;
  batch_id: string | null;
  actor_type: string;
  action: string;
  patch_before_json: string | null;
  patch_after_json: string | null;
}

interface SampleParts {
  batchId: string;
  /** The Space, unless the user deleted it or restored it from Trash. */
  space: Space | null;
  /** It holds something the user added or changed, so it stays. */
  isSpaceInUse: boolean;
  items: Item[];
  pageIds: string[];
  habitIds: string[];
  cycleIds: string[];
  labelIds: string[];
  fieldIds: string[];
  /** Untouched sample default list IDs (removed with the sample Space when unused). */
  listIds: string[];
  /** Sample examples that a person or an agent changed, so they stay. */
  kept: KeptSampleEntry[];
  /** The untouched sample "Quick wins" saved view from creation time, if recorded. */
  initialQuickWins: SpaceSavedView | null;
}

const OWNED_HABIT_FIELDS = [
  "title",
  "description",
  "targetPerWeek",
  "dailyTarget",
  "unit",
  "breaks",
  "archivedAt",
  "color",
  "spaceId",
] as const;

const HABIT_FIELD_DEFAULTS: Partial<Record<(typeof OWNED_HABIT_FIELDS)[number], unknown>> = {
  dailyTarget: null,
  unit: "",
  breaks: [],
  archivedAt: null,
};

const OWNED_CYCLE_FIELDS = [
  "name",
  "description",
  "startDate",
  "endDate",
  "status",
  "finishedSummary",
] as const;

const CYCLE_FIELD_DEFAULTS: Partial<Record<(typeof OWNED_CYCLE_FIELDS)[number], unknown>> = {
  finishedSummary: null,
};

const OWNED_LABEL_FIELDS = ["name", "color", "spaceId"] as const;
const OWNED_FIELD_DEF_FIELDS = ["label", "options"] as const;
const OWNED_LIST_FIELDS = ["name", "description", "color", "archivedAt"] as const;

function parseJsonObject(raw: string | null): Record<string, unknown> | null {
  return raw ? safeJsonParse<Record<string, unknown> | null>(raw, null) : null;
}

/** Whether the entire last `removeSample` batch is still in effect (no reversible event undone). */
function isRemovalActive(ctx: CoreContext, removedBatchId: string | null | undefined): boolean {
  if (!removedBatchId) return false;
  const rows = ctx.conn.db
    .prepare(
      `SELECT seq, action FROM event_log
       WHERE batch_id = ? AND action != 'event.undone'`,
    )
    .all(removedBatchId) as Array<{ seq: number; action: string }>;
  const reversible = rows.filter((row) => REVERSIBLE_ACTIONS.has(row.action));
  return reversible.length > 0 && reversible.every((row) => !isUndone(ctx, row.seq));
}

/** Active (not undone) history events written by a person or an agent for one entity. */
function activeActorEvents(
  ctx: CoreContext,
  entityType: string,
  entityId: string,
): EntityEventRow[] {
  const rows = ctx.conn.db
    .prepare(
      `SELECT seq, batch_id, actor_type, action, patch_before_json, patch_after_json
       FROM event_log
       WHERE entity_type = ? AND entity_id = ?
         AND actor_type IN ('user', 'agent')
         AND action != 'event.undone'
       ORDER BY seq ASC`,
    )
    .all(entityType, entityId) as unknown as EntityEventRow[];
  return rows.filter((row) => !isUndone(ctx, row.seq));
}

function isRestored(ctx: CoreContext, entityType: string, entityId: string): boolean {
  return activeActorEvents(ctx, entityType, entityId).some(
    (ev) => ev.action === `${entityType}.restored`,
  );
}

/** Renaming a page also rewrites `[[links]]` to it in other texts; that is not an edit of those texts. */
function isWikiLinkRefactorEvent(
  ctx: CoreContext,
  event: EntityEventRow,
  entityType: "item" | "page",
  entityId: string,
  patchAfter: Record<string, unknown>,
): boolean {
  if (event.actor_type !== "user" || !event.batch_id) return false;
  const keys = Object.keys(patchAfter);
  const expectedKey = entityType === "item" ? "description" : "contentMd";
  if (keys.length !== 1 || keys[0] !== expectedKey) return false;
  const pageRenames = ctx.conn.db
    .prepare(
      `SELECT seq, entity_id, patch_after_json FROM event_log
       WHERE batch_id = ? AND action = 'page.updated' AND actor_type = 'user'`,
    )
    .all(event.batch_id) as Array<{
    seq: number;
    entity_id: string;
    patch_after_json: string | null;
  }>;
  return pageRenames.some((row) => {
    if (entityType === "page" && row.entity_id === entityId) return false;
    if (isUndone(ctx, row.seq)) return false;
    const after = parseJsonObject(row.patch_after_json);
    return after !== null && "title" in after;
  });
}

function isOwnedItem(
  ctx: CoreContext,
  item: Item,
  initial: Record<string, unknown> | null,
  sampleSpaceId: string | null,
): boolean {
  const hasComment = ctx.conn.db
    .prepare(
      `SELECT 1 FROM item_comments
       WHERE item_id = ? AND deleted_at IS NULL AND actor_type IN ('user', 'agent')
       LIMIT 1`,
    )
    .get(item.id);
  if (hasComment) return true;

  const hasLinkedPage = ctx.conn.db
    .prepare(
      `SELECT 1 FROM pages p
       LEFT JOIN spaces s ON s.id = p.space_id
       WHERE p.linked_item_id = ? AND p.deleted_at IS NULL
         AND (p.space_id IS NULL OR s.deleted_at IS NULL)
       LIMIT 1`,
    )
    .get(item.id);
  if (hasLinkedPage) return true;

  if (readItemLinks(item.meta).length > 0) return true;

  const events = activeActorEvents(ctx, "item", item.id);
  if (events.some((ev) => ev.action === "item.restored")) return true;

  const initialTitle = typeof initial?.title === "string" ? initial.title : null;
  const initialDescription = typeof initial?.description === "string" ? initial.description : null;
  const initialSpaceId =
    initial && "spaceId" in initial ? ((initial.spaceId as string | null) ?? null) : undefined;

  for (const ev of events) {
    if (ev.action !== "item.updated") continue;
    const after = parseJsonObject(ev.patch_after_json);
    if (!after) continue;
    if ("title" in after && (initialTitle === null || item.title !== initialTitle)) {
      return true;
    }
    if (
      "description" in after &&
      !isWikiLinkRefactorEvent(ctx, ev, "item", item.id, after) &&
      (initialDescription === null || item.description !== initialDescription)
    ) {
      return true;
    }
    if (
      "spaceId" in after &&
      item.spaceId !== sampleSpaceId &&
      (initialSpaceId === undefined || item.spaceId !== initialSpaceId)
    ) {
      return true;
    }
  }
  return false;
}

function isOwnedPage(
  ctx: CoreContext,
  page: Page,
  initial: Record<string, unknown> | null,
  sampleSpaceId: string | null,
): boolean {
  const events = activeActorEvents(ctx, "page", page.id);
  if (events.some((ev) => ev.action === "page.restored")) return true;

  const initialTitle = typeof initial?.title === "string" ? initial.title : null;
  const initialContent = typeof initial?.contentMd === "string" ? initial.contentMd : null;
  const initialSpaceId =
    initial && "spaceId" in initial ? ((initial.spaceId as string | null) ?? null) : undefined;

  for (const ev of events) {
    if (ev.action !== "page.updated") continue;
    const after = parseJsonObject(ev.patch_after_json);
    if (!after) continue;
    if ("title" in after && (initialTitle === null || page.title !== initialTitle)) {
      return true;
    }
    if (
      "contentMd" in after &&
      !isWikiLinkRefactorEvent(ctx, ev, "page", page.id, after) &&
      (initialContent === null || page.contentMd !== initialContent)
    ) {
      return true;
    }
    if (
      "spaceId" in after &&
      page.spaceId !== sampleSpaceId &&
      (initialSpaceId === undefined || page.spaceId !== initialSpaceId)
    ) {
      return true;
    }
    if ("linkedItemId" in after && page.linkedItemId !== null) {
      return true;
    }
  }
  return false;
}

function isOwnedHabit(
  ctx: CoreContext,
  habit: Habit,
  initial: Record<string, unknown> | null,
): boolean {
  const events = activeActorEvents(ctx, "habit", habit.id);
  if (events.some((ev) => ev.action === "habit.restored")) return true;
  if (
    activeActorEvents(ctx, "habit_entries", habit.id).some(
      (ev) => ev.action === "habit_entries.imported",
    )
  ) {
    return true;
  }

  let entriesByDate: Map<string, { completed: number; value: number | null; note: string }> | null =
    null;
  const getEntry = (dateKey: string) => {
    if (!entriesByDate) {
      const rows = ctx.conn.db
        .prepare("SELECT date_key, completed, value, note FROM habit_entries WHERE habit_id = ?")
        .all(habit.id) as Array<{
        date_key: string;
        completed: number;
        value: number | null;
        note: string;
      }>;
      entriesByDate = new Map(rows.map((row) => [row.date_key, row]));
    }
    return entriesByDate.get(dateKey);
  };

  for (const ev of events) {
    if (ev.action === "habit.updated") {
      const after = parseJsonObject(ev.patch_after_json);
      if (!after) continue;
      for (const field of OWNED_HABIT_FIELDS) {
        if (field in after) {
          const baseline = initial
            ? field in initial
              ? initial[field]
              : HABIT_FIELD_DEFAULTS[field]
            : undefined;
          if (!initial || !deepEqual(habit[field], baseline)) {
            return true;
          }
        }
      }
      continue;
    }
    if (ev.action === "habit.logged") {
      const before = parseJsonObject(ev.patch_before_json);
      const after = parseJsonObject(ev.patch_after_json);
      const dateKey = typeof after?.dateKey === "string" ? after.dateKey : null;
      if (!dateKey || !after) continue;
      const current = getEntry(dateKey);
      if (!current) continue;
      if (after.completed === true && before?.completed !== true && current.completed === 1) {
        return true;
      }
      if (
        typeof after.value === "number" &&
        after.value > 0 &&
        after.value !== before?.value &&
        typeof current.value === "number" &&
        current.value > 0
      ) {
        return true;
      }
      if (
        typeof after.note === "string" &&
        after.note.length > 0 &&
        after.note !== before?.note &&
        current.note.length > 0
      ) {
        return true;
      }
    }
  }
  return false;
}

function isOwnedCycle(
  ctx: CoreContext,
  cycle: Cycle,
  initial: Record<string, unknown> | null,
): boolean {
  const events = activeActorEvents(ctx, "cycle", cycle.id);
  if (events.some((ev) => ev.action === "cycle.restored")) return true;
  for (const ev of events) {
    if (ev.action !== "cycle.updated") continue;
    const after = parseJsonObject(ev.patch_after_json);
    if (!after) continue;
    for (const field of OWNED_CYCLE_FIELDS) {
      if (field in after) {
        const baseline = initial
          ? field in initial
            ? initial[field]
            : CYCLE_FIELD_DEFAULTS[field]
          : undefined;
        if (!initial || !deepEqual(cycle[field], baseline)) {
          return true;
        }
      }
    }
  }
  return false;
}

function isOwnedLabel(
  ctx: CoreContext,
  label: Label,
  initial: Record<string, unknown> | null,
): boolean {
  const events = activeActorEvents(ctx, "label", label.id);
  if (events.some((ev) => ev.action === "label.restored")) return true;
  for (const ev of events) {
    if (ev.action !== "label.updated") continue;
    const after = parseJsonObject(ev.patch_after_json);
    if (!after) continue;
    for (const field of OWNED_LABEL_FIELDS) {
      if (field in after && (!initial || !deepEqual(label[field], initial[field]))) {
        return true;
      }
    }
  }
  return false;
}

function isOwnedFieldDefinition(
  ctx: CoreContext,
  field: FieldDefinition,
  initial: Record<string, unknown> | null,
): boolean {
  const events = activeActorEvents(ctx, "field_def", field.id);
  if (events.some((ev) => ev.action === "field_def.restored")) return true;
  for (const ev of events) {
    if (ev.action !== "field_def.updated") continue;
    const after = parseJsonObject(ev.patch_after_json);
    if (!after) continue;
    for (const fieldName of OWNED_FIELD_DEF_FIELDS) {
      if (fieldName in after && (!initial || !deepEqual(field[fieldName], initial[fieldName]))) {
        return true;
      }
    }
  }
  return false;
}

function isOwnedList(
  ctx: CoreContext,
  list: SpaceList,
  initial: Record<string, unknown> | null,
): boolean {
  const events = [
    ...activeActorEvents(ctx, "list", list.id),
    ...activeActorEvents(ctx, "project", list.id),
  ];
  if (events.some((ev) => ev.action === "list.restored" || ev.action === "project.restored")) {
    return true;
  }
  for (const ev of events) {
    if (ev.action !== "list.updated" && ev.action !== "project.updated") continue;
    const after = parseJsonObject(ev.patch_after_json);
    if (!after) continue;
    for (const fieldName of OWNED_LIST_FIELDS) {
      if (fieldName in after && (!initial || !deepEqual(list[fieldName], initial[fieldName]))) {
        return true;
      }
    }
  }
  return false;
}

function isUntouchedSampleQuickWinsView(
  view: SpaceSavedView,
  initialQuickWins: SpaceSavedView | null,
): boolean {
  if (view.id !== SAVED_VIEW_ID) return false;
  return initialQuickWins === null || deepEqual(view, initialQuickWins);
}

/** What there still is of the sample. Null when removing it would change nothing. */
function findSample(ctx: CoreContext): SampleParts | null {
  const stored = readAppState<StoredSampleState>(ctx, STATE_KEY);
  const batchId = stored?.batchId;
  if (!batchId) return null;
  if (isRemovalActive(ctx, stored?.removedBatchId)) return null;

  const created = ctx.conn.db
    .prepare(
      `SELECT entity_type AS type, entity_id AS id, patch_after_json
       FROM event_log
       WHERE batch_id = ? AND action LIKE '%.created'
       ORDER BY seq ASC`,
    )
    .all(batchId) as unknown as CreatedSampleRow[];

  const sampleSpaceId = created.find((entry) => entry.type === "space")?.id ?? null;
  const rawSpace = sampleSpaceId ? getSpace(ctx, sampleSpaceId) : null;
  const space = rawSpace && !isRestored(ctx, "space", rawSpace.id) ? rawSpace : null;

  const sampleSpaceSetup = sampleSpaceId
    ? parseJsonObject(
        (
          ctx.conn.db
            .prepare(
              `SELECT patch_after_json FROM event_log
               WHERE batch_id = ? AND entity_type = 'space' AND entity_id = ? AND action = 'space.updated'
               ORDER BY seq DESC LIMIT 1`,
            )
            .get(batchId, sampleSpaceId) as { patch_after_json: string | null } | undefined
        )?.patch_after_json ?? null,
      )
    : null;
  const initialSampleSettings =
    sampleSpaceSetup?.settings &&
    typeof sampleSpaceSetup.settings === "object" &&
    !Array.isArray(sampleSpaceSetup.settings)
      ? (sampleSpaceSetup.settings as Record<string, unknown>)
      : null;
  const initialQuickWins = initialSampleSettings
    ? (readSavedViews(initialSampleSettings).find((v) => v.id === SAVED_VIEW_ID) ?? null)
    : null;

  const findWithInitial = <T>(
    type: string,
    get: (ctx: CoreContext, id: string) => T | null,
  ): Array<{ entity: T; initial: Record<string, unknown> | null }> =>
    created.flatMap((entry) => {
      if (entry.type !== type) return [];
      const entity = get(ctx, entry.id);
      if (!entity) return [];
      const initial = parseJsonObject(entry.patch_after_json);
      return [{ entity, initial }];
    });

  const kept: KeptSampleEntry[] = [];

  const items: Item[] = [];
  for (const { entity, initial } of findWithInitial("item", getItem)) {
    if (isOwnedItem(ctx, entity, initial, sampleSpaceId)) {
      kept.push({ id: entity.id, type: "item", title: entity.title });
    } else {
      items.push(entity);
    }
  }

  const pageIds: string[] = [];
  for (const { entity, initial } of findWithInitial("page", getPage)) {
    if (isOwnedPage(ctx, entity, initial, sampleSpaceId)) {
      kept.push({ id: entity.id, type: "page", title: entity.title });
    } else {
      pageIds.push(entity.id);
    }
  }

  const habitIds: string[] = [];
  for (const { entity, initial } of findWithInitial("habit", getHabit)) {
    if (isOwnedHabit(ctx, entity, initial)) {
      kept.push({ id: entity.id, type: "habit", title: entity.title });
    } else {
      habitIds.push(entity.id);
    }
  }

  const removingItemIdsJson = JSON.stringify(items.map(({ id }) => id));

  const referencedCycleIds = new Set<string>(
    (
      ctx.conn.db
        .prepare(
          `SELECT DISTINCT cycle_id
           FROM items
           WHERE deleted_at IS NULL
             AND cycle_id IS NOT NULL
             AND id NOT IN (SELECT value FROM json_each(?))`,
        )
        .all(removingItemIdsJson) as Array<{ cycle_id: string }>
    ).map((row) => row.cycle_id),
  );

  const referencedLabelIds = new Set<string>(
    (
      ctx.conn.db
        .prepare(
          `SELECT DISTINCT je.value AS label_id
           FROM items i, json_each(i.label_ids_json) je
           WHERE i.deleted_at IS NULL
             AND i.label_ids_json != '[]'
             AND i.id NOT IN (SELECT value FROM json_each(?))`,
        )
        .all(removingItemIdsJson) as Array<{ label_id: string }>
    ).map((row) => row.label_id),
  );

  for (const activeSpace of listSpaces(ctx)) {
    for (const template of parseSpaceItemTemplates(activeSpace.settings)) {
      for (const labelId of template.labelIds) {
        referencedLabelIds.add(labelId);
      }
    }
    for (const view of readSavedViews(activeSpace.settings)) {
      if (
        activeSpace.id === sampleSpaceId &&
        isUntouchedSampleQuickWinsView(view, initialQuickWins)
      ) {
        continue;
      }
      for (const labelId of view.labelIds) {
        referencedLabelIds.add(labelId);
      }
      for (const cycleId of view.cycleIds) {
        referencedCycleIds.add(cycleId);
      }
    }
  }
  for (const view of listSmartViews(ctx)) {
    for (const labelId of view.filter.labelIds) {
      referencedLabelIds.add(labelId);
    }
  }

  const referencedFieldKeys = new Set<string>(
    sampleSpaceId
      ? (
          ctx.conn.db
            .prepare(
              `SELECT DISTINCT jf.key AS field_key
               FROM items i, json_each(i.fields_json) jf
               WHERE i.space_id = ?
                 AND i.deleted_at IS NULL
                 AND i.id NOT IN (SELECT value FROM json_each(?))
                 AND i.fields_json != '{}'
                 AND json_valid(i.fields_json)
                 AND json_type(i.fields_json) = 'object'
                 AND jf.type != 'null'
                 AND NOT (jf.type = 'text' AND TRIM(jf.value) = '')`,
            )
            .all(sampleSpaceId, removingItemIdsJson) as Array<{ field_key: string }>
        ).map((row) => row.field_key)
      : [],
  );

  const cycleIds = findWithInitial("cycle", getCycle)
    .filter(
      ({ entity, initial }) =>
        !isOwnedCycle(ctx, entity, initial) && !referencedCycleIds.has(entity.id),
    )
    .map(({ entity }) => entity.id);
  const labelIds = findWithInitial("label", getLabel)
    .filter(
      ({ entity, initial }) =>
        !isOwnedLabel(ctx, entity, initial) && !referencedLabelIds.has(entity.id),
    )
    .map(({ entity }) => entity.id);
  const fieldIds = space
    ? findWithInitial("field_def", getFieldDefinition)
        .filter(
          ({ entity, initial }) =>
            !isOwnedFieldDefinition(ctx, entity, initial) && !referencedFieldKeys.has(entity.key),
        )
        .map(({ entity }) => entity.id)
    : [];
  const listIds = space
    ? [...findWithInitial("list", getList), ...findWithInitial("project", getList)]
        .filter(({ entity, initial }) => !isOwnedList(ctx, entity, initial))
        .map(({ entity }) => entity.id)
    : [];

  const removingIds = [
    ...items.map(({ id }) => id),
    ...pageIds,
    ...habitIds,
    ...cycleIds,
    ...labelIds,
    ...fieldIds,
    ...listIds,
  ];
  const isSpaceInUse = space !== null && hasOther(ctx, space, removingIds, initialQuickWins);

  const isGone =
    items.length === 0 &&
    [pageIds, habitIds, cycleIds, labelIds, fieldIds].every((ids) => ids.length === 0) &&
    (space === null || (isSpaceInUse && withoutSampleSetup(space, initialQuickWins) === null));
  return isGone
    ? null
    : {
        batchId,
        space,
        isSpaceInUse,
        items,
        pageIds,
        habitIds,
        cycleIds,
        labelIds,
        fieldIds,
        listIds,
        kept,
        initialQuickWins,
      };
}

/** Whether a Space holds anything customized or not in this list of IDs being removed. */
function hasOther(
  ctx: CoreContext,
  space: Space,
  removingIds: readonly string[],
  initialQuickWins: SpaceSavedView | null,
): boolean {
  if (space.repoPath) return true;
  if (space.name !== SPACE_NAME) return true;
  if (space.description !== DESCRIPTION) return true;
  if (space.settings.agentInstructions !== AGENT_INSTRUCTIONS) return true;
  if (parseSpaceItemTemplates(space.settings).length > 0) return true;
  if (
    readSavedViews(space.settings).some(
      (view) => !isUntouchedSampleQuickWinsView(view, initialQuickWins),
    )
  ) {
    return true;
  }

  const knownIds = JSON.stringify(removingIds);
  return ["items", "pages", "habits", "cycles", "lists", "labels", "field_definitions"].some(
    (table) =>
      ctx.conn.db
        .prepare(
          `SELECT 1 FROM ${table}
         WHERE space_id = ? AND deleted_at IS NULL
           AND id NOT IN (SELECT value FROM json_each(?))
         LIMIT 1`,
        )
        .get(space.id, knownIds),
  );
}

/** Takes the settings of the sample out of a Space that stays. Null when there are none left. */
function withoutSampleSetup(
  space: Space,
  initialQuickWins: SpaceSavedView | null,
): UpdateSpaceInput | null {
  const views = readSavedViews(space.settings);
  const ownViews = views.filter((view) => !isUntouchedSampleQuickWinsView(view, initialQuickWins));
  const hasInstructions = space.settings.agentInstructions === AGENT_INSTRUCTIONS;
  const hasDescription = space.description === DESCRIPTION;
  if (ownViews.length === views.length && !hasInstructions && !hasDescription) return null;
  return {
    description: hasDescription ? "" : space.description,
    settings: {
      savedViews: ownViews,
      ...(hasInstructions ? { agentInstructions: null } : {}),
    },
  };
}

export function getSample(ctx: CoreContext): SampleState | null {
  const sample = findSample(ctx);
  return sample && { spaceId: sample.space?.id ?? null };
}

/** Removes the untouched examples `addSample` made. What the user added or changed stays, and so does its Space. */
export function removeSample(ctx: CoreContext, options: MutationOptions = {}): RemoveSampleResult {
  assertHumanActor(options);
  return ctx.conn.transaction(() => {
    const sample = findSample(ctx);
    if (!sample) throw new B4WorkError("NOT_FOUND", "There is no sample project to remove");
    const { space, isSpaceInUse, items } = sample;
    const batchId = options.batchId ?? randomUUID();
    const opts: MutationOptions = { ...options, batchId };

    // An item takes its subtasks along when it is deleted, so those that stay move out first
    const sampleItemIds = new Set(items.map(({ id }) => id));
    for (const { id } of items) {
      const subtasks = ctx.conn.db
        .prepare("SELECT id FROM items WHERE parent_id = ? AND deleted_at IS NULL")
        .all(id) as Array<{ id: string }>;
      for (const subtask of subtasks) {
        if (!sampleItemIds.has(subtask.id)) updateItem(ctx, subtask.id, { parentId: null }, opts);
      }
    }

    let removedCount = 0;
    for (const { id } of items) {
      if (getItem(ctx, id)) removedCount += deleteItem(ctx, id, opts).deletedCount;
    }

    const everythingOn = withAllModulesOn(ctx);
    for (const id of sample.pageIds) {
      deletePage(everythingOn, id, opts);
      removedCount += 1;
    }
    for (const id of sample.habitIds) {
      deleteHabit(everythingOn, id, opts);
      removedCount += 1;
    }
    for (const id of sample.cycleIds) {
      deleteCycle(everythingOn, id, opts);
      removedCount += 1;
    }
    for (const id of sample.labelIds) {
      deleteLabel(everythingOn, id, opts);
      removedCount += 1;
    }
    for (const id of sample.fieldIds) {
      deleteFieldDefinition(everythingOn, id, opts);
      removedCount += 1;
    }

    if (space && isSpaceInUse) {
      for (const id of sample.listIds) {
        const hasRemainingItems = Boolean(
          ctx.conn.db
            .prepare("SELECT 1 FROM items WHERE list_id = ? AND deleted_at IS NULL LIMIT 1")
            .get(id),
        );
        if (!hasRemainingItems && countActiveListsInSpace(ctx, space.id) > 1) {
          deleteList(everythingOn, id, opts);
          removedCount += 1;
        }
      }
      const setupPatch = withoutSampleSetup(space, sample.initialQuickWins);
      if (setupPatch) updateSpace(ctx, space.id, setupPatch, opts);
    } else if (space) {
      deleteSpace(ctx, space.id, opts);
      removedCount += 1;
    }

    writeAppState(ctx, STATE_KEY, { batchId: sample.batchId, removedBatchId: batchId });
    return {
      batchId,
      keptSpaceName: space && isSpaceInUse ? space.name : null,
      kept: sample.kept,
      removedCount,
    };
  });
}

/** A module that was switched off since keeps what is in it, and refuses to change it. */
function withAllModulesOn(ctx: CoreContext): CoreContext {
  return {
    ...ctx,
    isModuleEnabled: () => true,
    assertModuleEnabled: () => {},
    listEffectiveModules: (spaceId) =>
      ctx
        .listEffectiveModules(spaceId)
        .map((m) => ({ ...m, globalMode: "enabled", globalEnabled: true, effectiveEnabled: true })),
  };
}

import { randomUUID } from "node:crypto";
import {
  cleanLine,
  cleanText,
  extractLinksFromTitle,
  type FieldDefinition,
  type Item,
  type ItemLink,
  type ItemLinkInput,
  inferItemLinkKind,
  isDateKey,
  MAX_ITEM_LINKS,
  MAX_REPEAT_BREAKS,
  MAX_REPEAT_COUNT,
  MAX_REPEAT_INTERVAL,
  normalizeItemLinkKey,
  REPEAT_FREQUENCIES,
  REPEAT_WEEKDAYS,
  type RepeatRule,
  type SpaceWithMeta,
  validateItemLinkUrl,
  validateRepeatRule,
  type WaitingOn,
} from "@b4work/contracts";
import { parseSpaceItemTemplates } from "@b4work/core";
import { z } from "zod";
import type { AgentApi, Command } from "./api.ts";
import { WAITING_ON } from "./describe.ts";
import { findItem, findItemId } from "./ids.ts";
import { fieldsOf, findField, isNamed, type Names, notFound } from "./names.ts";
import {
  clockTime,
  day,
  dayOrTime,
  type Input,
  line,
  listOf,
  markdown,
  name,
  version,
} from "./tool.ts";

const PRIORITIES = ["none", "low", "medium", "high", "urgent"] as const;
const WAITING = Object.values(WAITING_ON) as [AgentWaitingOn, ...AgentWaitingOn[]];
export type AgentWaitingOn = (typeof WAITING_ON)[WaitingOn];

export function toWaitingOn(given: AgentWaitingOn): WaitingOn {
  const [found] = Object.entries(WAITING_ON).find(([, value]) => value === given) ?? [];
  return found as WaitingOn;
}

export const priority = () => z.enum(PRIORITIES);
export const waitingOn = () => z.enum(WAITING);
const daySlot = () => z.enum(["morning", "afternoon", "evening"]);
const minutes = () => z.number().int().min(1).max(480);
const repeatWeekday = () => z.enum(REPEAT_WEEKDAYS);
const repeatRule = () =>
  z
    .object({
      frequency: z.enum(REPEAT_FREQUENCIES),
      interval: z.number().int().min(1).max(MAX_REPEAT_INTERVAL).optional(),
      from: z
        .enum(["scheduled", "completion"])
        .optional()
        .describe(
          "What the next day counts from: the planned day, or the day it was done (not allowed with weekdays, monthWeekday, or monthLastDay)",
        ),
      weekdays: z
        .array(repeatWeekday())
        .min(1)
        .max(7)
        .optional()
        .describe("For weekly repeats: specific days of the week, such as ['mon', 'thu']"),
      monthWeekday: z
        .object({
          week: z
            .number()
            .int()
            .min(-1)
            .max(4)
            .describe("1 to 4 for first through fourth, or -1 for last"),
          weekday: repeatWeekday(),
        })
        .strict()
        .optional()
        .describe(
          "For monthly repeats: a weekday of the month, such as { week: 1, weekday: 'tue' }",
        ),
      monthLastDay: z
        .boolean()
        .optional()
        .describe("For monthly repeats: true to repeat on the last day of each month"),
      until: day().optional().describe("Last day the repeat may land on, such as 2027-01-10"),
      count: z
        .number()
        .int()
        .min(1)
        .max(MAX_REPEAT_COUNT)
        .optional()
        .describe("How many times to repeat, counting this open item as the first"),
      breaks: z
        .array(
          z
            .object({
              from: day().describe("First skipped day, such as 2027-03-08"),
              to: day().describe("Last skipped day, such as 2027-03-14"),
            })
            .strict(),
        )
        .max(MAX_REPEAT_BREAKS)
        .optional()
        .describe("Holiday or pause date ranges to skip over"),
    })
    .strict();
const itemIds = () => listOf(name(), 20).describe("IDs of the items that have to be done first");
const planBlockerRefs = () =>
  listOf(name(), 20).describe(
    "Keys of other items in this list, or IDs of existing items that have to be done first",
  );
const customFields = () =>
  z.record(z.string(), z.unknown()).describe("Custom fields of the Space, by name");

const planSubtaskShape = {
  key: line(64)
    .optional()
    .describe("Short local key so another item in this call can list it in blockedBy"),
  title: line(240),
  description: markdown()
    .optional()
    .describe("Markdown. [Title](b4work://item/<id>) links to an item"),
  status: name().optional(),
  priority: priority().optional(),
  labels: listOf(name(), 20).optional(),
  project: name().optional().describe("Project name or ID in the Space"),
  cycle: name().optional(),
  scheduledFor: dayOrTime()
    .optional()
    .describe(
      "Day to work on it, such as 2026-12-24, or with a local time such as 2026-12-24T14:30",
    ),
  startTime: clockTime().optional().describe("Optional local 24-hour time, such as 14:30"),
  daySlot: daySlot().optional(),
  dueOn: day().optional().describe("Deadline"),
  estimatedMinutes: minutes().optional(),
  repeatRule: repeatRule().optional(),
  waitingOn: waitingOn().optional(),
  waitingNote: line(500).optional().describe("What it waits for"),
  agentRef: line(500)
    .optional()
    .describe("Agent, chat, branch (bare name, such as new-header), or pull request"),
  links: z
    .array(z.object({ url: line(2048), title: line(120).optional() }).strict())
    .max(10)
    .optional()
    .describe("Such as a pull request or page to look at"),
  blockedBy: planBlockerRefs().optional(),
  fields: customFields().optional(),
};

const planSubtaskObject = z.object(planSubtaskShape).strict();
const planSubtaskEntry = z.union([line(240), planSubtaskObject]);

function planItemObject(maxPlanItems: number) {
  return z
    .object({
      ...planSubtaskShape,
      space: name().optional(),
      parentId: name().optional().describe("Makes it a subtask of an existing item"),
      subtasks: z
        .array(planSubtaskEntry)
        .max(maxPlanItems)
        .optional()
        .describe("Subtasks: titles as strings, or objects with their own fields"),
    })
    .strict();
}

export function createItemInput(maxPlanItems = 25) {
  return {
    title: line(240).optional(),
    space: name().optional(),
    description: markdown()
      .optional()
      .describe("Markdown. [Title](b4work://item/<id>) links to an item"),
    status: name().optional(),
    priority: priority().optional(),
    labels: listOf(name(), 20).optional(),
    project: name().optional().describe("Project name or ID in the Space"),
    cycle: name().optional(),
    scheduledFor: dayOrTime()
      .optional()
      .describe(
        "Day to work on it, such as 2026-12-24, or with a local time such as 2026-12-24T14:30",
      ),
    startTime: clockTime().optional().describe("Optional local 24-hour time, such as 14:30"),
    daySlot: daySlot().optional(),
    dueOn: day().optional().describe("Deadline"),
    estimatedMinutes: minutes().optional(),
    repeatRule: repeatRule().optional(),
    waitingOn: waitingOn().optional(),
    waitingNote: line(500).optional().describe("What it waits for"),
    agentRef: line(500)
      .optional()
      .describe("Agent, chat, branch (bare name, such as new-header), or pull request"),
    links: z
      .array(z.object({ url: line(2048), title: line(120).optional() }).strict())
      .max(10)
      .optional()
      .describe("Such as a pull request or page to look at"),
    parentId: name().optional().describe("Makes it a subtask of this item"),
    blockedBy: itemIds().optional(),
    fields: customFields().optional(),
    subtasks: z
      .array(planSubtaskEntry)
      .max(maxPlanItems)
      .optional()
      .describe(
        "Subtasks to add under this item: titles as strings, or objects with their own fields",
      ),
    items: z
      .array(planItemObject(maxPlanItems))
      .min(1)
      .max(maxPlanItems)
      .optional()
      .describe(
        `Ordered list of related items (up to ${maxPlanItems} total including subtasks). Give an item a \`key\` so other items in this call can reference it in \`blockedBy\`.`,
      ),
    template: name().optional().describe("Start from this template of the Space"),
    copyOf: name().optional().describe("Copy this item, with its subtasks"),
  };
}

export function updateItemInput(maxItems: number) {
  return {
    itemIds: listOf(name(), maxItems),
    title: line(240).optional(),
    space: name().nullable().optional(),
    description: markdown()
      .optional()
      .describe(
        "Replaces the whole description (needs expectedVersion when it already has text). Markdown. [Title](b4work://item/<id>) links to an item",
      ),
    find: markdown()
      .refine((v) => v.length > 0, "This is empty")
      .optional()
      .describe("Exact text to replace in the description, instead of sending the whole thing"),
    replaceWith: markdown()
      .optional()
      .describe("What replaces find (use an empty string to remove it)"),
    everywhere: z
      .boolean()
      .optional()
      .describe("true replaces every match of find; otherwise find must match only once"),
    status: name().optional(),
    priority: priority().optional(),
    addLabels: listOf(name(), 20).optional(),
    removeLabels: listOf(name(), 20).optional(),
    labels: listOf(name(), 20).optional().describe("Replaces all labels"),
    project: name()
      .nullable()
      .optional()
      .describe("Project name or ID in the Space, or null to clear"),
    cycle: name().nullable().optional(),
    scheduledFor: dayOrTime()
      .nullable()
      .optional()
      .describe(
        "Day to work on it, such as 2026-12-24, or with a local time such as 2026-12-24T14:30",
      ),
    startTime: clockTime()
      .nullable()
      .optional()
      .describe("Optional local 24-hour time, such as 14:30, or null to clear"),
    daySlot: daySlot().nullable().optional(),
    dueOn: day().nullable().optional().describe("Deadline"),
    estimatedMinutes: minutes().nullable().optional(),
    repeatRule: repeatRule().nullable().optional(),
    waitingOn: waitingOn().nullable().optional(),
    waitingNote: line(500).nullable().optional().describe("What it waits for"),
    agentRef: line(500)
      .nullable()
      .optional()
      .describe("Agent, chat, branch (bare name, such as new-header), or pull request"),
    links: z
      .array(z.object({ url: line(2048), title: line(120).optional() }).strict())
      .max(10)
      .nullable()
      .optional()
      .describe("Adds links such as a pull request or page, or null to clear all links"),
    removeLinks: listOf(line(2048), 10)
      .optional()
      .describe("Removes links by URL without touching other links"),
    parentId: name().nullable().optional().describe("Makes it a subtask of this item"),
    blockedBy: itemIds().optional(),
    fields: customFields().optional(),
    completed: z.boolean().optional(),
    archived: z
      .boolean()
      .optional()
      .describe(
        "Put out of active lists (still found by search and completed-date lists, and can be brought back)",
      ),
    skipOccurrence: z
      .boolean()
      .optional()
      .describe("Moves a repeating item to its next day without doing it"),
    expectedVersion: version().optional(),
  };
}

export type CreateItemInput = Input<ReturnType<typeof createItemInput>>;
export type UpdateItemInput = Input<ReturnType<typeof updateItemInput>>;
type PlanItemInputEntry = z.infer<ReturnType<typeof planItemObject>>;
type PlanSubtaskInputEntry = z.infer<typeof planSubtaskObject>;

/** The change of an item that these words ask for, with IDs in place of names. */
async function toPayload(
  input: Omit<
    UpdateItemInput,
    "itemIds" | "completed" | "archived" | "skipOccurrence" | "links" | "removeLinks"
  >,
  space: SpaceWithMeta | undefined,
  names: Names,
  api: AgentApi,
  forSubtask = false,
) {
  const {
    space: _,
    status,
    labels,
    addLabels: _add,
    removeLabels: _remove,
    project,
    cycle,
    dueOn,
    waitingOn,
    parentId,
    blockedBy,
    fields,
    repeatRule: rawRepeatRule,
    ...rest
  } = input;
  let validatedRepeatRule: RepeatRule | null | undefined;
  if (rawRepeatRule === null || rawRepeatRule === undefined) {
    validatedRepeatRule = rawRepeatRule;
  } else {
    const checked = validateRepeatRule(rawRepeatRule);
    if (!checked.ok) throw new Error(checked.error);
    validatedRepeatRule = checked.value;
  }
  const projectId =
    project === null
      ? null
      : project !== undefined
        ? names.findProject(space, project).id
        : undefined;
  return {
    ...rest,
    ...(validatedRepeatRule !== undefined ? { repeatRule: validatedRepeatRule } : {}),
    statusId: status && names.findStatus(space, status, forSubtask).id,
    labelIds: labels?.map((label) => names.findLabel(space, label).id),
    ...(projectId !== undefined ? { projectId } : {}),
    cycleId: cycle && names.findCycle(space, cycle).id,
    dueAt: dueOn && `${dueOn}T23:59:59.000Z`,
    waitingOn: waitingOn && toWaitingOn(waitingOn),
    parentId: parentId && (await findItemId(api, parentId)),
    blockedByIds: blockedBy && (await Promise.all(blockedBy.map((id) => findItemId(api, id)))),
    fields: fields && toFieldValues(space, fields),
  };
}

function toFieldValues(space: SpaceWithMeta | undefined, given: Record<string, unknown>) {
  const fields = fieldsOf(space);
  const entries = Object.entries(given).map(([wanted, value]) => {
    const field = findField(fields, wanted);
    if (!field) {
      const where = space ? ` in ${space.space.name}` : " for items without a Space";
      throw notFound(
        "custom field",
        wanted,
        fields.map(({ label }) => label),
        where,
      );
    }
    return [field.key, value === null ? null : toFieldValue(field, value)];
  });
  return Object.fromEntries(entries);
}

function toFieldValue({ label, type, options }: FieldDefinition, value: unknown): unknown {
  switch (type) {
    case "checkbox":
      if (typeof value === "boolean") return value;
      throw new Error(`"${label}" is true or false.`);
    case "number":
      if (typeof value === "number") return value;
      throw new Error(`"${label}" is a number.`);
    case "rating":
      if ([1, 2, 3, 4, 5].includes(value as number)) return value;
      throw new Error(`"${label}" is a number from 1 to 5.`);
    case "date":
      if (isDateKey(value)) return value;
      throw new Error(`"${label}" is a date, such as 2026-12-24.`);
    case "select": {
      const option = options.find((entry) => isNamed(entry, String(value)));
      if (option !== undefined) return option;
      throw notFound("option", String(value), options, ` for "${label}"`);
    }
    case "url":
      if (typeof value === "string") return cleanLine(value);
      throw new Error(`"${label}" is a text.`);
    default:
      if (typeof value === "string") return cleanText(value);
      throw new Error(`"${label}" is a text.`);
  }
}

/** Without what an agent left out. */
function givenKeys(input: Record<string, unknown>): string[] {
  return Object.keys(input).filter((key) => input[key] !== undefined);
}

function assertOnly(input: Record<string, unknown>, allowed: readonly string[], why: string) {
  const others = givenKeys(input).filter((key) => !allowed.includes(key));
  if (others.length > 0) throw new Error(`${why}: ${others.join(", ")}.`);
}

function crossSpaceSubtaskMessage(parentSpaceId: string | null, names: Names): string {
  if (parentSpaceId !== null) {
    const parentSpaceName = names.spaceName(parentSpaceId);
    if (parentSpaceName) {
      return `A subtask has to stay in the same Space as its parent item ("${parentSpaceName}").`;
    }
  }
  return parentSpaceId === null
    ? "A subtask has to stay in the same Space as its parent item (which is not in a Space)."
    : "A subtask has to stay in the same Space as its parent item.";
}

function normalizeSubtaskEntry(entry: string | PlanSubtaskInputEntry): PlanSubtaskInputEntry {
  return typeof entry === "string" ? { title: entry } : entry;
}

async function resolvePlanBlockers(
  refs: readonly string[] | undefined,
  planKeys: ReadonlySet<string>,
  api: AgentApi,
): Promise<{ blockedByIds?: string[]; blockedByKeys?: string[] }> {
  if (!refs || refs.length === 0) return {};
  const blockedByKeys: string[] = [];
  const blockedByIds: string[] = [];
  for (const ref of refs) {
    if (planKeys.has(ref)) {
      if (!blockedByKeys.includes(ref)) blockedByKeys.push(ref);
    } else {
      const id = await findItemId(api, ref);
      if (!blockedByIds.includes(id)) blockedByIds.push(id);
    }
  }
  return {
    ...(blockedByIds.length > 0 ? { blockedByIds } : {}),
    ...(blockedByKeys.length > 0 ? { blockedByKeys } : {}),
  };
}

async function toCreatePlanCommand(
  rawEntries: readonly PlanItemInputEntry[],
  defaultSpaceName: string | undefined,
  defaultProjectName: string | undefined,
  names: Names,
  api: AgentApi,
  maxPlanItems: number,
): Promise<Command> {
  let totalCount = 0;
  const explicitKeys = new Set<string>();
  const usedKeys = new Set<string>();

  for (let i = 0; i < rawEntries.length; i += 1) {
    const entry = rawEntries[i];
    if (!entry) continue;
    totalCount += 1;
    if (entry.key) {
      if (explicitKeys.has(entry.key)) {
        throw new Error(`Item ${i + 1} ("${entry.title}"): duplicate key "${entry.key}".`);
      }
      explicitKeys.add(entry.key);
      usedKeys.add(entry.key);
    }
    for (const rawSub of entry.subtasks ?? []) {
      const sub = normalizeSubtaskEntry(rawSub);
      totalCount += 1;
      if (sub.key) {
        if (explicitKeys.has(sub.key)) {
          throw new Error(
            `Subtask "${sub.title}" of "${entry.title}": duplicate key "${sub.key}".`,
          );
        }
        explicitKeys.add(sub.key);
        usedKeys.add(sub.key);
      }
    }
  }

  if (totalCount > maxPlanItems) {
    throw new Error(
      maxPlanItems === 25
        ? `You can add at most ${maxPlanItems} items at once including subtasks (got ${totalCount}). Use b4work_propose_action to propose a larger plan (up to 200 items).`
        : `A plan can have at most ${maxPlanItems} items including subtasks (got ${totalCount}).`,
    );
  }

  const allocKey = (prefix: string): string => {
    let candidate = prefix;
    let suffix = 2;
    while (usedKeys.has(candidate)) {
      candidate = `${prefix}-${suffix}`;
      suffix += 1;
    }
    usedKeys.add(candidate);
    return candidate;
  };

  const assigned = rawEntries.map((entry, idx) => {
    const key = entry.key ?? allocKey(`step-${idx + 1}`);
    const subtasks = (entry.subtasks ?? []).map((rawSub, subIdx) => {
      const sub = normalizeSubtaskEntry(rawSub);
      return { ...sub, key: sub.key ?? allocKey(`step-${idx + 1}-${subIdx + 1}`) };
    });
    return { ...entry, key, subtasks };
  });

  const resolvedDefaultSpace =
    defaultSpaceName !== undefined ? await names.findSpace(defaultSpaceName) : undefined;
  const resolvedDefaultProject =
    defaultProjectName !== undefined
      ? names.findProject(resolvedDefaultSpace, defaultProjectName)
      : undefined;

  const resolvedItems = [];
  for (let i = 0; i < assigned.length; i += 1) {
    const entry = assigned[i];
    if (!entry) continue;
    try {
      const parent = entry.parentId !== undefined ? await findItem(api, entry.parentId) : null;
      const requestedSpace =
        entry.space !== undefined
          ? await names.findSpace(entry.space)
          : (resolvedDefaultSpace ??
            (resolvedDefaultProject ? names.space(resolvedDefaultProject.spaceId) : undefined));
      if (parent && requestedSpace && requestedSpace.space.id !== parent.spaceId) {
        throw new Error(crossSpaceSubtaskMessage(parent.spaceId, names));
      }
      const effectiveProjectName = entry.project ?? defaultProjectName;
      const inferredSpaceFromProject =
        !requestedSpace && !parent && effectiveProjectName !== undefined
          ? names.space(names.findProject(undefined, effectiveProjectName).spaceId)
          : undefined;
      const space =
        entry.space === undefined && parent
          ? names.space(parent.spaceId)
          : (requestedSpace ?? inferredSpaceFromProject);
      const { key, links, blockedBy, subtasks, space: _space, ...rest } = entry;
      const { title: cleanTitle, meta } = extractTitleAndMetaLinks(rest.title, links);
      const payload = await toPayload(
        {
          ...rest,
          ...(effectiveProjectName !== undefined ? { project: effectiveProjectName } : {}),
          title: cleanTitle,
          blockedBy: undefined,
        },
        space,
        names,
        api,
        rest.parentId !== undefined,
      );
      const blockers = await resolvePlanBlockers(blockedBy, explicitKeys, api);

      const resolvedSubtasks = [];
      for (const sub of subtasks) {
        try {
          const { key: subKey, links: subLinks, blockedBy: subBlockedBy, ...subRest } = sub;
          const { title: cleanSubTitle, meta: subMeta } = extractTitleAndMetaLinks(
            subRest.title,
            subLinks,
          );
          const subPayload = await toPayload(
            { ...subRest, title: cleanSubTitle, blockedBy: undefined },
            space,
            names,
            api,
            true,
          );
          const subBlockers = await resolvePlanBlockers(subBlockedBy, explicitKeys, api);
          resolvedSubtasks.push({
            key: subKey,
            ...subPayload,
            ...subBlockers,
            ...(subMeta ? { meta: subMeta } : {}),
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new Error(`Subtask "${sub.title}": ${msg}`);
        }
      }

      resolvedItems.push({
        key,
        ...payload,
        ...blockers,
        spaceId: space?.space.id ?? null,
        ...(meta ? { meta } : {}),
        ...(resolvedSubtasks.length > 0 ? { subtasks: resolvedSubtasks } : {}),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Item ${i + 1} ("${entry.title}"): ${msg}`);
    }
  }

  return { commandId: "items.create_plan", payload: { items: resolvedItems } };
}

export async function toCreateCommand(
  input: CreateItemInput,
  names: Names,
  api: AgentApi,
  maxPlanItems = 25,
): Promise<Command> {
  const { template, copyOf, title, items, subtasks } = input;
  if (items !== undefined) {
    assertOnly(
      input,
      ["items", "space", "project"],
      "When using items, put each item's fields inside items (only space and project can also be set at the top level)",
    );
    return toCreatePlanCommand(items, input.space, input.project, names, api, maxPlanItems);
  }
  if (copyOf !== undefined) {
    assertOnly(
      input,
      ["copyOf", "title", "scheduledFor"],
      "Change these with b4work_update_item, once there is a copy",
    );
    const payload = { id: await findItemId(api, copyOf), title, scheduledFor: input.scheduledFor };
    return { commandId: "items.duplicate", payload };
  }

  // A subtask belongs to the Space of its item
  const parent = input.parentId !== undefined ? await findItem(api, input.parentId) : null;
  const requestedSpace = input.space === undefined ? undefined : await names.findSpace(input.space);
  if (parent && requestedSpace && requestedSpace.space.id !== parent.spaceId) {
    throw new Error(crossSpaceSubtaskMessage(parent.spaceId, names));
  }
  const inferredSpaceFromProject =
    input.space === undefined && !parent && input.project !== undefined
      ? names.space(names.findProject(undefined, input.project).spaceId)
      : undefined;
  const space =
    input.space === undefined
      ? (names.space(parent?.spaceId ?? null) ?? inferredSpaceFromProject)
      : requestedSpace;

  if (template !== undefined) {
    const fromTemplate = [
      "template",
      "title",
      "space",
      "project",
      "status",
      "cycle",
      "scheduledFor",
    ];
    assertOnly(
      input,
      [...fromTemplate, "dueOn", "waitingOn", "waitingNote"],
      "Change these with b4work_update_item, once there is an item",
    );
    if (!space) throw new Error("Say which Space has this template.");
    const templates = parseSpaceItemTemplates(space.space.settings);
    const found = templates.find((entry) => isNamed(entry.name, template));
    if (!found) {
      throw notFound(
        "template",
        template,
        templates.map((entry) => entry.name),
        ` in ${space.space.name}`,
      );
    }
    const { template: _, links: _links, subtasks: _subs, items: _items, ...values } = input;
    const payload = await toPayload(values, space, names, api);
    return {
      commandId: "items.instantiate_template",
      payload: { ...payload, spaceId: space.space.id, templateId: found.id },
    };
  }

  if (title === undefined) throw new Error("Give the item a title.");
  if (subtasks !== undefined && subtasks.length > 0) {
    const { template: _t, copyOf: _c, items: _i, ...singleItem } = input;
    return toCreatePlanCommand(
      [{ ...singleItem, title, subtasks }],
      undefined,
      undefined,
      names,
      api,
      maxPlanItems,
    );
  }

  const { links, subtasks: _emptySubtasks, items: _omitItems, ...rest } = input;
  const { title: cleanTitle, meta } = extractTitleAndMetaLinks(title, links);
  const payload = await toPayload(
    { ...rest, title: cleanTitle },
    space,
    names,
    api,
    rest.parentId !== undefined,
  );
  return {
    commandId: "items.create",
    payload: { ...payload, spaceId: space?.space.id ?? null, ...(meta ? { meta } : {}) },
  };
}

function extractTitleAndMetaLinks(
  title: string,
  links: ReadonlyArray<{ url: string; title?: string }> | undefined,
): { title: string; meta: { links: ItemLink[] } | undefined } {
  const extracted = extractLinksFromTitle(title);
  const combinedLinks = [
    ...(links ?? []),
    ...extracted.links.map((link) => ({ url: link.url, title: link.title })),
  ];
  return {
    title: extracted.title,
    meta: toMetaLinks(combinedLinks),
  };
}

function toMetaLinks(
  given: ReadonlyArray<{ url: string; title?: string }> | undefined,
): { links: ItemLink[] } | undefined {
  if (!given?.length) return undefined;
  const seen = new Set<string>();
  const out: ItemLink[] = [];
  for (const { url, title } of given) {
    if (out.length >= MAX_ITEM_LINKS) break;
    const check = validateItemLinkUrl(url);
    if (!check.ok) throw new Error(check.error);
    const key = normalizeItemLinkKey(check.url);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      id: randomUUID().slice(0, 12),
      url: check.url,
      ...(title ? { title } : {}),
      kind: inferItemLinkKind(check.url),
    });
  }
  return out.length > 0 ? { links: out } : undefined;
}

function toLinkInputs(given: ReadonlyArray<{ url: string; title?: string }>): ItemLinkInput[] {
  const byUrl = new Map<string, number>();
  const out: ItemLinkInput[] = [];
  for (const { url, title } of given) {
    const check = validateItemLinkUrl(url);
    if (!check.ok) throw new Error(check.error);
    const key = normalizeItemLinkKey(check.url);
    const existingIndex = byUrl.get(key);
    if (existingIndex !== undefined) {
      if (title) {
        const current = out[existingIndex];
        if (current) out[existingIndex] = { ...current, title };
      }
      continue;
    }
    byUrl.set(key, out.length);
    out.push({ url: check.url, ...(title ? { title } : {}) });
  }
  return out;
}

/** What `items.bulk_update` can't do. */
const ONLY_FOR_ONE_ITEM = [
  "title",
  "description",
  "find",
  "replaceWith",
  "everywhere",
  "labels",
  "repeatRule",
  "agentRef",
  "links",
  "removeLinks",
  "blockedBy",
  "fields",
  "skipOccurrence",
  "expectedVersion",
];

/** One change for each Space, because the same name has another ID in each. */
export async function toUpdateCommands(
  input: UpdateItemInput,
  names: Names,
  api: AgentApi,
): Promise<Command[]> {
  const { itemIds, completed, archived, skipOccurrence, links, removeLinks, ...changes } = input;
  const found = await Promise.all(itemIds.map((id) => findItem(api, id)));
  const items = [...new Map(found.map((item) => [item.id, item])).values()];
  const [first] = items;
  if (!first) throw new Error("Say which items to change.");

  if (skipOccurrence) {
    assertOnly(
      input,
      ["itemIds", "skipOccurrence", "expectedVersion"],
      "Skipping goes on its own, without",
    );
    const payload = { id: first.id, expectedVersion: input.expectedVersion };
    if (items.length === 1) return [{ commandId: "items.skip_occurrence", payload }];
  }
  if (givenKeys(input).every((key) => key === "itemIds" || key === "expectedVersion")) {
    throw new Error("Say what to change.");
  }

  const hasFind = changes.find !== undefined;
  const hasReplaceWith = changes.replaceWith !== undefined;
  const hasTargeted = hasFind || hasReplaceWith || changes.everywhere !== undefined;
  if (hasFind && !hasReplaceWith) {
    throw new Error("Give replaceWith alongside find (use an empty string to remove it).");
  }
  if (!hasFind && hasReplaceWith) {
    throw new Error("Give find alongside replaceWith.");
  }
  if (changes.everywhere !== undefined && !hasFind) {
    throw new Error("everywhere only works together with find and replaceWith.");
  }
  if (hasTargeted && changes.description !== undefined) {
    throw new Error("Use either find and replaceWith, or description, not both.");
  }

  const now = new Date().toISOString();
  const target =
    changes.space === undefined || changes.space === null
      ? changes.space
      : await names.findSpace(changes.space);
  const spaceId = target === null ? null : target?.space.id;
  const spaceOf = (item: Item) => names.space(spaceId === undefined ? item.spaceId : spaceId);
  const toChange = async (space: SpaceWithMeta | undefined, forSubtask = false) => ({
    ...(await toPayload(changes, space, names, api, forSubtask)),
    spaceId,
    completedAt: completed === undefined ? undefined : completed ? now : null,
    archivedAt: archived === undefined ? undefined : archived ? now : null,
  });
  const { addLabels = [], removeLabels = [] } = changes;

  if (items.length === 1) {
    if (
      changes.description !== undefined &&
      first.description.trim().length > 0 &&
      input.expectedVersion === undefined
    ) {
      throw new Error(
        "To replace the description, read the item and give its version as expectedVersion. Someone may have written there.",
      );
    }
    if (changes.parentId !== undefined && changes.parentId !== null) {
      const nextParent = await findItem(api, changes.parentId);
      const effectiveSpaceId = spaceId === undefined ? first.spaceId : spaceId;
      if (effectiveSpaceId !== nextParent.spaceId) {
        throw new Error(crossSpaceSubtaskMessage(nextParent.spaceId, names));
      }
    }
    const space = spaceOf(first);
    const forSubtask =
      (changes.parentId !== undefined ? changes.parentId : first.parentId) !== null;
    const change: Record<string, unknown> = await toChange(space, forSubtask);
    if (addLabels.length > 0) {
      change.addLabelIds = addLabels.map((label) => names.findLabel(space, label).id);
    }
    if (removeLabels.length > 0) {
      change.removeLabelIds = names.labelIds(space, removeLabels);
    }
    if (links === null) {
      change.clearLinks = true;
    } else if (links !== undefined && links.length > 0) {
      change.addLinks = toLinkInputs(links);
    }
    if (removeLinks && removeLinks.length > 0) {
      change.removeLinkUrls = removeLinks.map((url) => {
        const check = validateItemLinkUrl(url);
        if (!check.ok) throw new Error(check.error);
        return check.url;
      });
    }
    return [{ commandId: "items.update", payload: { ...change, id: first.id } }];
  }

  const single = givenKeys(input).filter((key) => ONLY_FOR_ONE_ITEM.includes(key));
  if (single.length > 0) {
    throw new Error(`These can only be changed for one item at a time: ${single.join(", ")}.`);
  }
  if (changes.parentId !== undefined && changes.parentId !== null) {
    const nextParent = await findItem(api, changes.parentId);
    for (const item of items) {
      const effectiveSpaceId = spaceId === undefined ? item.spaceId : spaceId;
      if (effectiveSpaceId !== nextParent.spaceId) {
        throw new Error(crossSpaceSubtaskMessage(nextParent.spaceId, names));
      }
    }
  }
  const hasNames = Boolean(
    changes.status ?? changes.project ?? changes.cycle ?? changes.addLabels ?? removeLabels[0],
  );
  const groups = new Map<
    string,
    { space: SpaceWithMeta | undefined; forSubtask: boolean; ids: string[] }
  >();
  for (const item of items) {
    const space = hasNames ? spaceOf(item) : undefined;
    const nextIsSubtask =
      changes.parentId !== undefined ? changes.parentId !== null : item.parentId !== null;
    const forSubtask = Boolean(changes.status) && nextIsSubtask;
    const key = `${space?.space.id ?? ""}:${forSubtask ? "sub" : "top"}`;
    const entry = groups.get(key);
    if (entry) entry.ids.push(item.id);
    else groups.set(key, { space, forSubtask, ids: [item.id] });
  }
  return Promise.all(
    [...groups.values()].map(async ({ space, forSubtask, ids }) => ({
      commandId: "items.bulk_update",
      payload: {
        ids,
        patch: {
          ...(await toChange(space, forSubtask)),
          addLabelIds: changes.addLabels?.map((label) => names.findLabel(space, label).id),
          removeLabelIds: changes.removeLabels && names.labelIds(space, changes.removeLabels),
        },
      },
    })),
  );
}

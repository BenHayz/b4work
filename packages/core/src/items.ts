import { randomUUID } from "node:crypto";
import {
  ACTIVE_CYCLE_FILTER,
  type ArchiveDoneItemsInput,
  type ArchiveDoneItemsPreview,
  type ArchiveDoneItemsResult,
  agentIdFromClient,
  type BulkDeleteItemsInput,
  type BulkDeleteItemsResult,
  type BulkUpdateItemsInput,
  type BulkUpdateItemsResult,
  type CreateItemInput,
  type CreateItemsPlanInput,
  CreateItemsPlanInputSchema,
  type CreateItemsPlanResult,
  type DaySlot,
  type DuplicateItemInput,
  type DuplicateItemResult,
  dueDatesOf,
  type FieldDefinition,
  formatHumanDateKey,
  generateOrderKeyBetween,
  generateOrderKeysBetween,
  INVALID_DUE_DATE_MESSAGE,
  type InstantiateItemTemplateInput,
  type InstantiateItemTemplateResult,
  type Item,
  type ItemAncestor,
  type ItemGroupCounts,
  type ItemLink,
  ItemLinksArraySchema,
  type ItemSource,
  type ItemType,
  inferItemLinkKind,
  isDateKey,
  isSameItemAgent,
  isSilentAgentReturn,
  itemAgentId,
  knownAgentName,
  MAX_DUPLICATE_SUBTASKS,
  MAX_ITEM_LINKS,
  NO_CYCLE_FILTER,
  NO_LIST_FILTER,
  nextRequestDates,
  normalizeDueAtToDayIso,
  normalizeItemLinkKey,
  normalizeStartTime,
  parseScheduledForInput,
  plannedBoundsOf,
  type ReorderItemsInput,
  type RepeatRule,
  type RequestFields,
  readAgentSilentSince,
  readAgentStartedAt,
  readItemLinks,
  readItemStartTime,
  readRequestFields,
  reconcileScheduleAndWaiting,
  type SpaceList,
  type Status,
  type StatusGroup,
  type SubtaskCount,
  shiftDateKey,
  shiftDateKeyMonths,
  type UpdateItemInput,
  uncheckChecklistBoxes,
  validateItemLinkUrl,
} from "@b4work/contracts";
import { subtaskStatusGroup, usesSpaceStatusesForSubtasks } from "@b4work/contracts/statuses";
import { countOf } from "@b4work/contracts/words";
import {
  clearAgentTrackingMeta,
  clearSilentAgentMarkers,
  recordAgentSign,
} from "./agentActivity.ts";
import { recordAgentItemRead } from "./agentReads.ts";
import { readAppState } from "./appState.ts";
import type {
  CoreContext,
  ItemUpdateEffects,
  ListItemsFilter,
  MutationOptions,
} from "./context.ts";
import { validateCustomFieldValues } from "./customFields.ts";
import { isPutOff, putsDeadlineOff } from "./deadlines.ts";
import { assertStillVersion, B4WorkError } from "./errors.ts";
import { findActiveFocusSessionsForItems, unlinkActiveFocusSessionsForItems } from "./focus.ts";
import { resolveEntityId } from "./ids.ts";
import {
  buildIntakeSql,
  ensureDefaultList,
  ensureInboxList,
  peekDefaultSpaceId,
  readInboxListId,
  resolveDefaultListIdForSpace,
} from "./inbox.ts";
import { assertNotTaken } from "./itemOwnership.ts";
import {
  IS_BLOCKED_SQL,
  IS_OPEN_SQL,
  IS_TOP_LEVEL_SQL,
  ITEM_COLUMNS_SQL,
  ITEM_EFFECTIVE_END_DATE_SQL,
} from "./itemSql.ts";
import {
  filterValidLabelsForSpaceMove,
  getLabel,
  remapLabelsForSpaceMove,
  validateLabelIdsForSpace,
  validateLabelIdsForUpdate,
} from "./labels.ts";
import {
  deepEqual,
  type ItemRow,
  isStashedFieldKey,
  makeStashedFieldKey,
  mapItemRow,
  mapStatusRow,
  parseStashedFieldKey,
  type StatusRow,
  toIdRange,
} from "./mappers.ts";
import {
  assertAgentsAllowedForUntargetedAgent,
  buildAgentScopeSql,
  getAgentAccess,
} from "./modules.ts";
import { isPagesEnabledForScope, listSameSpaceLinkedDocPages, movePageToSpace } from "./pages.ts";
import {
  diffDateKeys,
  effectiveMonthlyAnchorDay,
  nextOccurrenceForItem,
  rememberedMonthlyAnchorDay,
  shiftIsoByDays,
  validateRepeatRule,
} from "./recurrence.ts";
import {
  assertSpaceNotArchivedForAgent,
  listFieldDefinitions,
  listSpaceItemTemplates,
} from "./spaces.ts";
import { applyTargetedTextEdit, assertValidTargetedEditPatch } from "./textEdit.ts";
import { carryRecurringTodayOrder, hasRecurringTodayOrderToCarry } from "./todayOrder.ts";
import { restoreConnectorCanceledItem } from "./trash.ts";

const FORBIDDEN_META_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ALLOWED_AGENT_CREATE_META_KEYS = new Set(["links", "startTime"]);

function assertAgentItemCreateMeta(meta: Record<string, unknown>): void {
  if (Object.hasOwn(meta, "email") || meta.connector === "email") {
    throw new B4WorkError("FORBIDDEN", "Agents cannot set verified email metadata.");
  }
  const disallowedKeys = Object.keys(meta).filter((k) => !ALLOWED_AGENT_CREATE_META_KEYS.has(k));
  if (disallowedKeys.length > 0) {
    throw new B4WorkError(
      "FORBIDDEN",
      `Agents cannot set internal item metadata (${disallowedKeys.join(", ")}).`,
    );
  }
}

function assertAgentItemCreateFields(input: CreateItemInput, options: MutationOptions): void {
  if (options.actor?.type !== "agent" || options.allowInternalAgentFields) return;
  if (input.id !== undefined) {
    throw new B4WorkError("FORBIDDEN", "Agents cannot specify an explicit item ID.");
  }
  if (input.source !== undefined) {
    throw new B4WorkError("FORBIDDEN", "Agents cannot specify item source.");
  }
  if (input.externalRef !== undefined) {
    throw new B4WorkError("FORBIDDEN", "Agents cannot set externalRef on items.");
  }
  if (input.meta !== undefined) {
    assertAgentItemCreateMeta(input.meta);
  }
}

function assertAgentItemUpdateFields(
  patch: UpdateItemInput | Record<string, unknown>,
  options: MutationOptions,
): void {
  if (options.actor?.type !== "agent" || options.allowInternalAgentFields) return;
  const rawPatch = patch as Record<string, unknown>;
  if (Object.hasOwn(rawPatch, "source") && rawPatch.source !== undefined) {
    throw new B4WorkError("FORBIDDEN", "Agents cannot modify item source.");
  }
  if (Object.hasOwn(rawPatch, "externalRef") && rawPatch.externalRef !== undefined) {
    throw new B4WorkError("FORBIDDEN", "Agents cannot modify item externalRef.");
  }
  if (Object.hasOwn(rawPatch, "meta") && rawPatch.meta !== undefined) {
    const rawMeta = rawPatch.meta;
    if (
      rawMeta &&
      typeof rawMeta === "object" &&
      !Array.isArray(rawMeta) &&
      (Object.hasOwn(rawMeta, "email") ||
        (rawMeta as Record<string, unknown>).connector === "email")
    ) {
      throw new B4WorkError("FORBIDDEN", "Agents cannot modify verified email metadata.");
    }
    throw new B4WorkError(
      "FORBIDDEN",
      "Agents cannot set item meta directly; use addLinks, removeLinkUrls, clearLinks, or startTime instead.",
    );
  }
}

const AGENT_OWNERSHIP_META_KEYS = [
  "answers",
  "openQuestions",
  "waitingSince",
  "askedAbout",
  "_t3WaitingKind",
  "agentStartedAt",
  "agentLastSignAt",
  "agentActorId",
  "agentSilentSince",
  "agentSilentLeftAt",
] as const;

function metaTouchesAgentWork(
  existingMeta: Record<string, unknown>,
  patchMeta: Record<string, unknown> | undefined,
): boolean {
  if (patchMeta === undefined) return false;
  return AGENT_OWNERSHIP_META_KEYS.some((key) => !deepEqual(existingMeta[key], patchMeta[key]));
}

function normalizeItemDueAt(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  const normalized = normalizeDueAtToDayIso(raw);
  if (!normalized) {
    throw new B4WorkError("VALIDATION", INVALID_DUE_DATE_MESSAGE);
  }
  return normalized.dueAt;
}

function normalizeItemMeta(
  raw: Record<string, unknown> | undefined,
  options: { allowAppSchemes?: boolean; existingLinks?: readonly ItemLink[] } = {},
): Record<string, unknown> {
  if (!raw) return {};
  const next: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (FORBIDDEN_META_KEYS.has(k)) {
      throw new B4WorkError("VALIDATION", "That internal detail can't be changed directly.");
    }
    next[k] = v;
  }
  if (Object.hasOwn(next, "startTime")) {
    const rawStartTime = next.startTime;
    if (rawStartTime === null || rawStartTime === undefined || rawStartTime === "") {
      delete next.startTime;
    } else if (typeof rawStartTime === "string") {
      const normalized = normalizeStartTime(rawStartTime);
      if (!normalized) {
        throw new B4WorkError("VALIDATION", "Use a 24-hour time such as 14:30.");
      }
      next.startTime = normalized;
    } else {
      throw new B4WorkError("VALIDATION", "Use a 24-hour time such as 14:30.");
    }
  }
  if (Object.hasOwn(next, "links")) {
    const rawLinks = next.links;
    const { links: _omitLinks, ...rest } = next;
    if (rawLinks === null || rawLinks === undefined) {
      return rest;
    }
    const parsed = ItemLinksArraySchema.safeParse(rawLinks);
    if (!parsed.success) {
      throw new B4WorkError(
        "VALIDATION",
        parsed.error.issues[0]?.message ?? "Invalid item reference links",
      );
    }
    const allowAppSchemes = options.allowAppSchemes === true;
    const existingKeys = !allowAppSchemes
      ? new Set((options.existingLinks ?? []).map((l) => normalizeItemLinkKey(l.url)))
      : null;
    const cleaned = parsed.data.map((l) => {
      const trimmedUrl = l.url.trim();
      if (!allowAppSchemes) {
        const strictCheck = validateItemLinkUrl(trimmedUrl);
        if (!strictCheck.ok && !existingKeys?.has(normalizeItemLinkKey(trimmedUrl))) {
          throw new B4WorkError("VALIDATION", strictCheck.error);
        }
      }
      return {
        id: l.id,
        url: trimmedUrl,
        ...(l.title && l.title.trim().length > 0 ? { title: l.title.trim() } : {}),
        kind: l.kind,
      };
    });
    if (cleaned.length === 0) {
      return rest;
    }
    return { ...rest, links: cleaned };
  }
  return next;
}

function applyIncrementalLinkOps(
  baseMeta: Record<string, unknown>,
  ops: Pick<UpdateItemInput, "addLinks" | "removeLinkUrls" | "clearLinks">,
  options: { allowAppSchemes?: boolean } = {},
): Record<string, unknown> {
  const hasAdd = Boolean(ops.addLinks && ops.addLinks.length > 0);
  const hasRemove = Boolean(ops.removeLinkUrls && ops.removeLinkUrls.length > 0);
  const hasClear = Boolean(ops.clearLinks);
  if (!hasAdd && !hasRemove && !hasClear) return baseMeta;

  let currentLinks: ItemLink[] = hasClear ? [] : readItemLinks(baseMeta);

  if (hasRemove && ops.removeLinkUrls) {
    const removeKeys = new Set(ops.removeLinkUrls.map((u) => normalizeItemLinkKey(u)));
    currentLinks = currentLinks.filter((link) => !removeKeys.has(normalizeItemLinkKey(link.url)));
  }

  if (hasAdd && ops.addLinks) {
    const byUrl = new Map(
      currentLinks.map((link, index) => [normalizeItemLinkKey(link.url), index]),
    );
    const out = [...currentLinks];
    const allowAppSchemes = options.allowAppSchemes === true;
    for (const entry of ops.addLinks) {
      const check = validateItemLinkUrl(entry.url, { allowAppSchemes });
      if (!check.ok) {
        throw new B4WorkError("VALIDATION", check.error);
      }
      const key = normalizeItemLinkKey(check.url);
      const trimmedTitle = entry.title?.trim() || undefined;
      const existingIndex = byUrl.get(key);
      if (existingIndex !== undefined) {
        const current = out[existingIndex];
        if (current) {
          out[existingIndex] = {
            ...current,
            ...(trimmedTitle ? { title: trimmedTitle } : {}),
            ...(entry.kind ? { kind: entry.kind } : {}),
          };
        }
        continue;
      }
      if (out.length >= MAX_ITEM_LINKS) {
        throw new B4WorkError("VALIDATION", `An item can have at most ${MAX_ITEM_LINKS} links.`);
      }
      byUrl.set(key, out.length);
      out.push({
        id: randomUUID().slice(0, 12),
        url: check.url,
        ...(trimmedTitle ? { title: trimmedTitle } : {}),
        kind: entry.kind ?? inferItemLinkKind(check.url),
      });
    }
    currentLinks = out;
  }

  if (currentLinks.length === 0) {
    if (!Object.hasOwn(baseMeta, "links")) return baseMeta;
    const { links: _omit, ...rest } = baseMeta;
    return rest;
  }
  return { ...baseMeta, links: currentLinks };
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

function toDistinctList<T extends string>(value: T | readonly T[] | undefined): T[] {
  if (value === undefined) return [];
  return Array.from(new Set(typeof value === "string" ? [value] : value)).filter(Boolean);
}

function placeholders(values: readonly unknown[]): string {
  return values.map(() => "?").join(", ");
}

/** When a day starts here, written as the timestamps in the database are. */
export function startOfDay(dateKey: string): string {
  const [year = 0, month = 1, day = 1] = dateKey.split("-").map(Number);
  return new Date(year, month - 1, day).toISOString();
}

function buildItemFilterClauses(
  ctx: CoreContext,
  filter: ListItemsFilter,
): {
  where: string;
  params: Array<string | number>;
} {
  const clauses: string[] = [
    "i.deleted_at IS NULL",
    "(i.space_id IS NULL OR s.deleted_at IS NULL)",
  ];
  const params: Array<string | number> = [];
  const todayKey = filter.dateKey ?? ctx.todayDateKey();

  if (filter.archivedOnly) {
    clauses.push("i.archived_at IS NOT NULL");
  } else if (!filter.includeArchived) {
    clauses.push("i.archived_at IS NULL");
  }
  const hasExplicitSpace =
    filter.spaceId !== undefined && (!Array.isArray(filter.spaceId) || filter.spaceId.length > 0);
  const includeArchivedSpaces =
    filter.includeArchivedSpaces === true ||
    hasExplicitSpace ||
    filter.idPrefix !== undefined ||
    filter.parentId !== undefined ||
    filter.archivedOnly === true ||
    filter.includeArchived === true ||
    filter.completedFrom !== undefined ||
    filter.completedTo !== undefined;
  if (!includeArchivedSpaces) {
    clauses.push("(i.space_id IS NULL OR s.archived_at IS NULL)");
  }
  if (filter.idPrefix !== undefined) {
    clauses.push("i.id >= ? AND i.id < ?");
    params.push(...toIdRange(filter.idPrefix));
  }
  if (filter.includeCompleted === false) {
    clauses.push(IS_OPEN_SQL);
  }
  const wantsIntakeOnly =
    filter.intakeOnly === true ||
    (filter.type === "intake" &&
      filter.listId === undefined &&
      (filter.spaceId === undefined || filter.spaceId === null));
  const wantsExcludeIntake = filter.excludeIntake === true || filter.excludeType === "intake";

  if (filter.spaceId !== undefined && !(wantsIntakeOnly && filter.spaceId === null)) {
    const spaceValues = Array.isArray(filter.spaceId) ? filter.spaceId : [filter.spaceId];
    if (spaceValues.length > 0) {
      const hasNull = spaceValues.includes(null);
      const nonNull = Array.from(
        new Set(spaceValues.filter((v): v is string => typeof v === "string" && v.length > 0)),
      );
      if (hasNull && nonNull.length > 0) {
        clauses.push(`(i.space_id IS NULL OR i.space_id IN (${placeholders(nonNull)}))`);
        params.push(...nonNull);
      } else if (hasNull) {
        clauses.push("i.space_id IS NULL");
      } else if (nonNull.length === 1) {
        clauses.push("i.space_id = ?");
        params.push(nonNull[0] as string);
      } else if (nonNull.length > 1) {
        clauses.push(`i.space_id IN (${placeholders(nonNull)})`);
        params.push(...nonNull);
      }
    }
  }
  if (filter.agentSpaceScope !== undefined) {
    const { allowsGlobal, allowedSpaceIds } = filter.agentSpaceScope;
    if (!allowsGlobal && allowedSpaceIds.length === 0) {
      clauses.push("1 = 0");
    } else if (allowsGlobal && allowedSpaceIds.length === 0) {
      clauses.push("i.space_id IS NULL");
    } else if (!allowsGlobal) {
      clauses.push(`i.space_id IN (${placeholders(allowedSpaceIds)})`);
      params.push(...allowedSpaceIds);
    } else {
      clauses.push(`(i.space_id IS NULL OR i.space_id IN (${placeholders(allowedSpaceIds)}))`);
      params.push(...allowedSpaceIds);
    }
  }
  if (filter.listId !== undefined) {
    const effectiveListSql =
      "CASE WHEN parent.id IS NOT NULL AND parent.deleted_at IS NULL THEN COALESCE(i.list_id, parent.list_id) ELSE i.list_id END";
    if (filter.listId === null) {
      clauses.push(
        `NOT EXISTS (SELECT 1 FROM lists l WHERE l.id = ${effectiveListSql} AND l.deleted_at IS NULL)`,
      );
    } else {
      const listChoices = toDistinctList(filter.listId);
      if (listChoices.length > 0) {
        const orParts: string[] = [];
        const concreteIds: string[] = [];
        let wantsNone = false;
        for (const choice of listChoices) {
          if (choice === NO_LIST_FILTER || choice === "null") {
            wantsNone = true;
          } else {
            concreteIds.push(choice);
          }
        }
        if (wantsNone) {
          orParts.push(
            `NOT EXISTS (SELECT 1 FROM lists l WHERE l.id = ${effectiveListSql} AND l.deleted_at IS NULL)`,
          );
        }
        if (concreteIds.length > 0) {
          orParts.push(`${effectiveListSql} IN (${placeholders(concreteIds)})`);
          params.push(...concreteIds);
        }
        if (orParts.length > 0) {
          clauses.push(`(${orParts.join(" OR ")})`);
        } else {
          clauses.push("1 = 0");
        }
      }
    }
  }
  if (filter.cycleId !== undefined) {
    if (filter.cycleId === null) {
      // Also when its cycle is gone: undoing a new cycle leaves the items as they are
      clauses.push(
        "NOT EXISTS (SELECT 1 FROM cycles c WHERE c.id = i.cycle_id AND c.deleted_at IS NULL)",
      );
    } else {
      const cycleChoices = toDistinctList(filter.cycleId);
      if (cycleChoices.length > 0) {
        const orParts: string[] = [];
        const concreteIds: string[] = [];
        let wantsNone = false;
        let wantsActive = false;
        for (const choice of cycleChoices) {
          if (choice === NO_CYCLE_FILTER || choice === "null") {
            wantsNone = true;
          } else if (choice === ACTIVE_CYCLE_FILTER) {
            wantsActive = true;
          } else {
            concreteIds.push(choice);
          }
        }
        if (wantsNone) {
          orParts.push(
            "NOT EXISTS (SELECT 1 FROM cycles c WHERE c.id = i.cycle_id AND c.deleted_at IS NULL)",
          );
        }
        if (wantsActive && todayKey) {
          orParts.push(
            "EXISTS (SELECT 1 FROM cycles c WHERE c.id = i.cycle_id AND c.deleted_at IS NULL AND c.status != 'completed' AND c.start_date <= ? AND c.end_date >= ?)",
          );
          params.push(todayKey, todayKey);
        }
        if (concreteIds.length > 0) {
          orParts.push(`i.cycle_id IN (${placeholders(concreteIds)})`);
          params.push(...concreteIds);
        }
        if (orParts.length > 0) {
          clauses.push(`(${orParts.join(" OR ")})`);
        } else {
          clauses.push("1 = 0");
        }
      }
    }
  }
  const labelIds = toDistinctList(filter.labelId);
  if (labelIds.length > 0 && filter.noLabel === true) {
    clauses.push(
      `(i.label_ids_json = '[]' OR EXISTS (SELECT 1 FROM json_each(i.label_ids_json) WHERE value IN (${placeholders(labelIds)})))`,
    );
    params.push(...labelIds);
  } else if (filter.noLabel === true) {
    clauses.push("i.label_ids_json = '[]'");
  } else if (labelIds.length > 0) {
    clauses.push(
      `EXISTS (SELECT 1 FROM json_each(i.label_ids_json) WHERE value IN (${placeholders(labelIds)}))`,
    );
    params.push(...labelIds);
  }
  const statusIds = toDistinctList(filter.statusId);
  if (statusIds.length > 0) {
    clauses.push(`i.status_id IN (${placeholders(statusIds)})`);
    params.push(...statusIds);
  }
  const statusGroups = toDistinctList(filter.statusGroup);
  if (statusGroups.length > 0) {
    const parts: string[] = [`st."group" IN (${placeholders(statusGroups)})`];
    params.push(...statusGroups);
    if (statusGroups.includes("done")) {
      parts.push("(i.status_id IS NULL AND i.completed_at IS NOT NULL)");
    }
    if (statusGroups.includes("todo")) {
      parts.push("(i.status_id IS NULL AND i.completed_at IS NULL)");
    }
    clauses.push(`(${parts.join(" OR ")})`);
  }
  const titleContains = filter.titleContains?.trim();
  if (titleContains) {
    clauses.push("instr(to_lower_case(i.title), ?) > 0");
    params.push(titleContains.toLowerCase());
  }
  if (filter.parentId !== undefined) {
    if (filter.parentId === null) {
      clauses.push("i.parent_id IS NULL");
    } else {
      clauses.push("i.parent_id = ?");
      params.push(filter.parentId);
    }
  }
  if (filter.topLevelOnly === true) {
    clauses.push(IS_TOP_LEVEL_SQL);
  }
  if (wantsIntakeOnly) {
    const intakeSql = buildIntakeSql(ctx, { useJoinedParentTopLevel: true });
    clauses.push(intakeSql.sql);
    params.push(...intakeSql.params);
  } else if (filter.type) {
    clauses.push("i.type = ?");
    params.push(filter.type);
  }
  if (wantsExcludeIntake) {
    const intakeSql = buildIntakeSql(ctx, { useJoinedParentTopLevel: true });
    if (intakeSql.inboxListId !== null) {
      clauses.push(`NOT ${intakeSql.sql}`);
      params.push(...intakeSql.params);
    }
  } else if (filter.excludeType) {
    clauses.push("i.type != ?");
    params.push(filter.excludeType);
  }
  const priorities = toDistinctList(filter.priority);
  if (priorities.length > 0) {
    clauses.push(`i.priority IN (${placeholders(priorities)})`);
    params.push(...priorities);
  }
  if (filter.scheduledFor) {
    clauses.push(
      `(i.scheduled_for IS NOT NULL AND i.scheduled_for <= ? AND ${ITEM_EFFECTIVE_END_DATE_SQL} >= ?)`,
    );
    params.push(filter.scheduledFor, filter.scheduledFor);
  }
  if (filter.scheduledFrom && filter.scheduledTo) {
    clauses.push(
      `((i.scheduled_for IS NOT NULL AND i.scheduled_for <= ? AND ${ITEM_EFFECTIVE_END_DATE_SQL} >= ?) OR (i.due_at IS NOT NULL AND substr(i.due_at, 1, 10) >= ? AND substr(i.due_at, 1, 10) <= ?))`,
    );
    params.push(filter.scheduledTo, filter.scheduledFrom, filter.scheduledFrom, filter.scheduledTo);
  } else if (filter.scheduledFrom) {
    clauses.push(`(i.scheduled_for IS NOT NULL AND ${ITEM_EFFECTIVE_END_DATE_SQL} >= ?)`);
    params.push(filter.scheduledFrom);
  } else if (filter.scheduledTo) {
    clauses.push("i.scheduled_for <= ?");
    params.push(filter.scheduledTo);
  }
  const planned = toDistinctList(filter.planned);
  if (planned.length > 0) {
    const { weekStart, weekEnd } = plannedBoundsOf(todayKey);
    const parts: string[] = [];
    for (const w of planned) {
      if (w === "none") {
        parts.push("i.scheduled_for IS NULL");
      } else if (w === "today_or_before") {
        parts.push("(i.scheduled_for IS NOT NULL AND i.scheduled_for <= ?)");
        params.push(todayKey);
      } else if (w === "this_week") {
        parts.push(
          "(i.scheduled_for IS NOT NULL AND i.scheduled_for >= ? AND i.scheduled_for <= ?)",
        );
        params.push(weekStart, weekEnd);
      } else if (w === "after_this_week") {
        parts.push("(i.scheduled_for IS NOT NULL AND i.scheduled_for > ?)");
        params.push(weekEnd);
      }
    }
    if (parts.length > 0) clauses.push(`(${parts.join(" OR ")})`);
  }
  const dueWindows = toDistinctList(filter.dueWindow);
  if (dueWindows.length > 0) {
    const parts: string[] = [];
    for (const w of dueWindows) {
      if (w === "none") {
        parts.push("i.due_at IS NULL");
      } else if (w === "has_due") {
        parts.push("i.due_at IS NOT NULL");
      } else {
        const { dueAfter, dueBefore } = dueDatesOf(w, todayKey);
        if (dueAfter && dueBefore) {
          parts.push(
            "(i.due_at IS NOT NULL AND substr(i.due_at, 1, 10) >= ? AND substr(i.due_at, 1, 10) <= ?)",
          );
          params.push(dueAfter, dueBefore);
        } else if (dueBefore) {
          parts.push("(i.due_at IS NOT NULL AND substr(i.due_at, 1, 10) <= ?)");
          params.push(dueBefore);
        } else if (dueAfter) {
          parts.push("(i.due_at IS NOT NULL AND substr(i.due_at, 1, 10) >= ?)");
          params.push(dueAfter);
        }
      }
    }
    if (parts.length > 0) clauses.push(`(${parts.join(" OR ")})`);
  }
  if (filter.dueBefore) {
    clauses.push("i.due_at IS NOT NULL AND substr(i.due_at, 1, 10) <= ?");
    params.push(filter.dueBefore);
  }
  if (filter.dueAfter) {
    clauses.push("i.due_at IS NOT NULL AND substr(i.due_at, 1, 10) >= ?");
    params.push(filter.dueAfter);
  }
  const estimates = toDistinctList(filter.estimate);
  if (estimates.length > 0) {
    const parts: string[] = [];
    for (const est of estimates) {
      if (est === "up_to_15m") {
        parts.push("(i.estimated_minutes IS NOT NULL AND i.estimated_minutes <= 15)");
      } else if (est === "up_to_60m") {
        parts.push("(i.estimated_minutes IS NOT NULL AND i.estimated_minutes <= 60)");
      } else if (est === "none") {
        parts.push("i.estimated_minutes IS NULL");
      }
    }
    if (parts.length > 0) clauses.push(`(${parts.join(" OR ")})`);
  }
  if (filter.createdFrom) {
    clauses.push("i.created_at >= ?");
    params.push(startOfDay(filter.createdFrom));
  }
  if (filter.createdTo) {
    clauses.push("i.created_at < ?");
    params.push(startOfDay(shiftDateKey(filter.createdTo, 1)));
  }
  if (filter.updatedFrom) {
    clauses.push("i.updated_at >= ?");
    params.push(startOfDay(filter.updatedFrom));
  }
  if (filter.updatedTo) {
    clauses.push("i.updated_at < ?");
    params.push(startOfDay(shiftDateKey(filter.updatedTo, 1)));
  }
  if (filter.updatedBefore) {
    clauses.push("i.updated_at < ?");
    params.push(startOfDay(shiftDateKey(filter.updatedBefore, 1)));
  }
  if (filter.completedFrom) {
    clauses.push("i.completed_at >= ?");
    params.push(startOfDay(filter.completedFrom));
  }
  if (filter.completedTo) {
    clauses.push("i.completed_at < ?");
    params.push(startOfDay(shiftDateKey(filter.completedTo, 1)));
  }
  if (filter.recentCompletedFrom && !filter.completedFrom && !filter.completedTo) {
    clauses.push("(i.completed_at IS NULL OR i.completed_at >= ?)");
    params.push(startOfDay(filter.recentCompletedFrom));
  }
  if (filter.unscheduled === true) {
    clauses.push("i.scheduled_for IS NULL");
  } else if (filter.unscheduled === false) {
    clauses.push("i.scheduled_for IS NOT NULL");
  }
  if (filter.repeating === true) {
    clauses.push("i.repeat_rule_json IS NOT NULL");
  }
  const respectAgentsVisibility = filter.includeDisabledAgents !== true;
  const agentsEnabledSql = respectAgentsVisibility
    ? buildAgentScopeSql(getAgentAccess(ctx).scope, "i.space_id")
    : null;
  const waitingOn = toDistinctList(filter.waitingOn);
  if (waitingOn.length > 0) {
    if (agentsEnabledSql) {
      const plain = waitingOn.filter((who) => who !== "agent" && who !== "any" && who !== "none");
      const anyOf: string[] = [];
      if (waitingOn.includes("agent")) {
        anyOf.push(`(i.waiting_on = 'agent' AND ${agentsEnabledSql.sql})`);
        params.push(...agentsEnabledSql.params);
      }
      if (waitingOn.includes("any")) {
        anyOf.push(
          `(i.waiting_on IS NOT NULL AND (i.waiting_on != 'agent' OR ${agentsEnabledSql.sql}))`,
        );
        params.push(...agentsEnabledSql.params);
      }
      if (waitingOn.includes("none")) {
        anyOf.push(
          `(i.waiting_on IS NULL OR (i.waiting_on = 'agent' AND NOT (${agentsEnabledSql.sql})))`,
        );
        params.push(...agentsEnabledSql.params);
      }
      if (plain.length > 0) {
        anyOf.push(`i.waiting_on IN (${placeholders(plain)})`);
        params.push(...plain);
      }
      clauses.push(`(${anyOf.join(" OR ")})`);
    } else {
      const someone = waitingOn.filter((who) => who !== "any" && who !== "none");
      const anyOf: string[] = [];
      if (waitingOn.includes("any")) anyOf.push("i.waiting_on IS NOT NULL");
      if (waitingOn.includes("none")) anyOf.push("i.waiting_on IS NULL");
      if (someone.length > 0) anyOf.push(`i.waiting_on IN (${placeholders(someone)})`);
      clauses.push(`(${anyOf.join(" OR ")})`);
      params.push(...someone);
    }
  }
  if (filter.unblockedOnly === true) {
    clauses.push(`NOT ${IS_BLOCKED_SQL}`);
  }
  if (filter.blockedOnly === true) {
    clauses.push(IS_BLOCKED_SQL);
  }
  if (filter.hasAgentRef === true) {
    if (agentsEnabledSql) {
      clauses.push(
        `(i.agent_ref IS NOT NULL AND TRIM(i.agent_ref) != '' AND ${agentsEnabledSql.sql})`,
      );
      params.push(...agentsEnabledSql.params);
    } else {
      clauses.push("i.agent_ref IS NOT NULL AND TRIM(i.agent_ref) != ''");
    }
  } else if (filter.hasAgentRef === false) {
    if (agentsEnabledSql) {
      clauses.push(
        `(i.agent_ref IS NULL OR TRIM(i.agent_ref) = '' OR NOT (${agentsEnabledSql.sql}))`,
      );
      params.push(...agentsEnabledSql.params);
    } else {
      clauses.push("(i.agent_ref IS NULL OR TRIM(i.agent_ref) = '')");
    }
  }

  return { where: `WHERE ${clauses.join(" AND ")}`, params };
}

export interface ItemStateTotals {
  total: number;
  openCount: number;
  doneCount: number;
  canceledCount: number;
}

export function countItems(ctx: CoreContext, filter: ListItemsFilter = {}): number {
  const { where, params } = buildItemFilterClauses(ctx, filter);
  const row = ctx.conn.db
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM items i
       LEFT JOIN spaces s ON s.id = i.space_id
       LEFT JOIN statuses st ON st.id = i.status_id
       LEFT JOIN items parent ON parent.id = i.parent_id
       ${where}`,
    )
    .get(...params) as { cnt: number };
  return row.cnt;
}

export function countItemTotals(
  ctx: CoreContext,
  filter: ListItemsFilter = {},
  options: { dateKey?: string } = {},
): ItemStateTotals {
  const todayKey = options.dateKey ?? filter.dateKey ?? ctx.todayDateKey();
  const { where, params } = buildItemFilterClauses(ctx, { ...filter, dateKey: todayKey });
  const row = ctx.conn.db
    .prepare(
      `SELECT
         COUNT(*) AS total,
         COALESCE(SUM(CASE WHEN ${IS_OPEN_SQL} THEN 1 ELSE 0 END), 0) AS openCount,
         COALESCE(SUM(CASE WHEN i.completed_at IS NOT NULL OR st."group" = 'done' THEN 1 ELSE 0 END), 0) AS doneCount,
         COALESCE(SUM(CASE WHEN i.completed_at IS NULL AND st."group" = 'canceled' THEN 1 ELSE 0 END), 0) AS canceledCount
       FROM items i
       LEFT JOIN spaces s ON s.id = i.space_id
       LEFT JOIN statuses st ON st.id = i.status_id
       LEFT JOIN items parent ON parent.id = i.parent_id
       ${where}`,
    )
    .get(...params) as {
    total: number;
    openCount: number;
    doneCount: number;
    canceledCount: number;
  };
  return {
    total: row.total,
    openCount: row.openCount,
    doneCount: row.doneCount,
    canceledCount: row.canceledCount,
  };
}

/** Counts completed items omitted by `filter.recentCompletedFrom`, grouped by status ID. */
export function countHiddenCompleted(
  ctx: CoreContext,
  filter: ListItemsFilter = {},
  options: { dateKey?: string } = {},
): { count: number; byStatus: Record<string, number> } {
  if (
    !filter.recentCompletedFrom ||
    filter.includeCompleted === false ||
    filter.completedFrom ||
    filter.completedTo
  ) {
    return { count: 0, byStatus: {} };
  }
  const { recentCompletedFrom: cutoff, ...baseFilter } = filter;
  const todayKey = options.dateKey ?? baseFilter.dateKey ?? ctx.todayDateKey();
  const { where, params } = buildItemFilterClauses(ctx, { ...baseFilter, dateKey: todayKey });
  const rows = ctx.conn.db
    .prepare(
      `SELECT COALESCE(i.status_id, 'no-status') AS statusKey, COUNT(*) AS cnt
       FROM items i
       LEFT JOIN spaces s ON s.id = i.space_id
       LEFT JOIN statuses st ON st.id = i.status_id
       LEFT JOIN items parent ON parent.id = i.parent_id
       ${where}
         AND i.completed_at IS NOT NULL
         AND i.completed_at < ?
       GROUP BY 1`,
    )
    .all(...params, startOfDay(cutoff)) as Array<{ statusKey: string; cnt: number }>;

  let count = 0;
  const byStatus: Record<string, number> = {};
  for (const row of rows) {
    if (row.cnt <= 0) continue;
    count += row.cnt;
    byStatus[row.statusKey] = row.cnt;
  }
  return { count, byStatus };
}

export function countItemGroups(
  ctx: CoreContext,
  filter: ListItemsFilter = {},
  options: { dateKey?: string } = {},
): ItemStateTotals & { groupCounts: ItemGroupCounts } {
  const todayKey = options.dateKey ?? filter.dateKey ?? ctx.todayDateKey();
  const { where, params } = buildItemFilterClauses(ctx, { ...filter, dateKey: todayKey });
  const respectAgentsVisibility = filter.includeDisabledAgents !== true;
  const agentsEnabledSql = respectAgentsVisibility
    ? buildAgentScopeSql(getAgentAccess(ctx).scope, "i.space_id")
    : null;
  const waitingOnKeySql = agentsEnabledSql
    ? `CASE
           WHEN i.completed_at IS NOT NULL OR st."group" = 'done' THEN 'done'
           WHEN st."group" = 'canceled' THEN 'canceled'
           WHEN i.waiting_on = 'agent' AND NOT (${agentsEnabledSql.sql}) THEN 'none'
           ELSE COALESCE(i.waiting_on, 'none')
         END`
    : `CASE
           WHEN i.completed_at IS NOT NULL OR st."group" = 'done' THEN 'done'
           WHEN st."group" = 'canceled' THEN 'canceled'
           ELSE COALESCE(i.waiting_on, 'none')
         END`;
  const waitingOnKeyParams = agentsEnabledSql ? agentsEnabledSql.params : [];
  const tomorrowKey = shiftDateKey(todayKey, 1);
  const rows = ctx.conn.db
    .prepare(
      `SELECT
         COALESCE(i.status_id, 'no-status') AS statusKey,
         CASE
           WHEN i.completed_at IS NOT NULL OR st."group" = 'done' THEN 'done'
           WHEN st."group" = 'canceled' THEN 'canceled'
           ELSE i.priority
         END AS priorityKey,
         ${waitingOnKeySql} AS waitingOnKey,
         CASE
           WHEN i.completed_at IS NOT NULL OR st."group" IN ('done', 'canceled') THEN 'done'
           WHEN i.scheduled_for IS NULL THEN 'none'
           WHEN i.scheduled_for <= ? AND ${ITEM_EFFECTIVE_END_DATE_SQL} >= ? THEN 'today'
           WHEN i.scheduled_for = ? THEN 'tomorrow'
           WHEN i.scheduled_for > ? THEN 'upcoming'
           ELSE 'earlier'
         END AS scheduleKey,
         CASE
           WHEN i.completed_at IS NOT NULL OR st."group" = 'done' THEN 'done'
           WHEN st."group" = 'canceled' THEN 'canceled'
           WHEN cyc.id IS NOT NULL THEN cyc.id
           ELSE 'none'
         END AS cycleKey,
         CASE
           WHEN i.completed_at IS NOT NULL OR st."group" = 'done' THEN 'done'
           WHEN st."group" = 'canceled' THEN 'canceled'
           WHEN lst.id IS NOT NULL THEN lst.id
           ELSE 'none'
         END AS listKey,
         CASE
           WHEN ${IS_OPEN_SQL} THEN 'open'
           WHEN i.completed_at IS NOT NULL OR st."group" = 'done' THEN 'done'
           ELSE 'canceled'
         END AS stateKey,
         COUNT(*) AS cnt
       FROM items i
       LEFT JOIN spaces s ON s.id = i.space_id
       LEFT JOIN statuses st ON st.id = i.status_id
       LEFT JOIN items parent ON parent.id = i.parent_id
       LEFT JOIN cycles cyc ON cyc.id = i.cycle_id AND cyc.deleted_at IS NULL
       LEFT JOIN lists lst ON lst.id = (CASE WHEN parent.id IS NOT NULL AND parent.deleted_at IS NULL THEN COALESCE(i.list_id, parent.list_id) ELSE i.list_id END) AND lst.deleted_at IS NULL
       ${where}
       GROUP BY 1, 2, 3, 4, 5, 6, 7`,
    )
    .all(...waitingOnKeyParams, todayKey, todayKey, tomorrowKey, tomorrowKey, ...params) as Array<{
    statusKey: string;
    priorityKey: string;
    waitingOnKey: string;
    scheduleKey: string;
    cycleKey: string;
    listKey: string;
    stateKey: "open" | "done" | "canceled";
    cnt: number;
  }>;

  const cycleCounts: Record<string, number> = {};
  const listCounts: Record<string, number> = {};
  const groupCounts: ItemGroupCounts = {
    status: {},
    priority: {},
    waitingOn: {},
    schedule: {},
    cycle: cycleCounts,
    list: listCounts,
  };
  let total = 0;
  let openCount = 0;
  let doneCount = 0;
  let canceledCount = 0;
  for (const row of rows) {
    total += row.cnt;
    if (row.stateKey === "open") openCount += row.cnt;
    else if (row.stateKey === "done") doneCount += row.cnt;
    else canceledCount += row.cnt;
    groupCounts.status[row.statusKey] = (groupCounts.status[row.statusKey] ?? 0) + row.cnt;
    groupCounts.priority[row.priorityKey] = (groupCounts.priority[row.priorityKey] ?? 0) + row.cnt;
    groupCounts.waitingOn[row.waitingOnKey] =
      (groupCounts.waitingOn[row.waitingOnKey] ?? 0) + row.cnt;
    groupCounts.schedule[row.scheduleKey] = (groupCounts.schedule[row.scheduleKey] ?? 0) + row.cnt;
    cycleCounts[row.cycleKey] = (cycleCounts[row.cycleKey] ?? 0) + row.cnt;
    listCounts[row.listKey] = (listCounts[row.listKey] ?? 0) + row.cnt;
  }
  return { total, openCount, doneCount, canceledCount, groupCounts };
}

function itemOrderBy(
  filter: ListItemsFilter,
  agentsEnabledSql: { sql: string; params: string[] } | null,
): { sql: string; params: string[] } {
  if (filter.sortBy) {
    const dir = filter.sortDir === "desc" ? "DESC" : "ASC";
    const tie = "to_lower_case(i.title) ASC, i.id ASC";
    switch (filter.sortBy) {
      case "title":
        return {
          sql: `ORDER BY to_lower_case(i.title) ${dir}, i.title ${dir}, i.id ASC`,
          params: [],
        };
      case "status":
        return {
          sql: `ORDER BY (st.id IS NULL) ASC, st.position ${dir}, st.rowid ${dir}, ${tie}`,
          params: [],
        };
      case "priority":
        return {
          sql: `ORDER BY CASE i.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 4 END ${dir}, ${tie}`,
          params: [],
        };
      case "waitingOn":
        if (agentsEnabledSql) {
          return {
            sql: `ORDER BY CASE WHEN i.waiting_on = 'agent' AND NOT (${agentsEnabledSql.sql}) THEN 4 ELSE CASE COALESCE(i.waiting_on, 'none') WHEN 'me' THEN 0 WHEN 'agent' THEN 1 WHEN 'other' THEN 2 WHEN 'date' THEN 3 ELSE 4 END END ${dir}, ${tie}`,
            params: agentsEnabledSql.params,
          };
        }
        return {
          sql: `ORDER BY CASE COALESCE(i.waiting_on, 'none') WHEN 'me' THEN 0 WHEN 'agent' THEN 1 WHEN 'other' THEN 2 WHEN 'date' THEN 3 ELSE 4 END ${dir}, ${tie}`,
          params: [],
        };
      case "scheduledFor":
        return {
          sql: `ORDER BY (i.scheduled_for IS NULL) ASC, i.scheduled_for ${dir}, ${tie}`,
          params: [],
        };
      case "dueAt":
        return { sql: `ORDER BY (i.due_at IS NULL) ASC, i.due_at ${dir}, ${tie}`, params: [] };
      case "updatedAt":
        return {
          sql: `ORDER BY (i.updated_at IS NULL) ASC, i.updated_at ${dir}, ${tie}`,
          params: [],
        };
    }
  }
  if (filter.archivedOnly) {
    return { sql: "ORDER BY i.archived_at DESC, i.updated_at DESC, i.rowid ASC", params: [] };
  }
  if (filter.openFirst) {
    return {
      sql: `ORDER BY CASE
                WHEN i.completed_at IS NOT NULL OR COALESCE(st."group", '') = 'done' THEN 1
                WHEN COALESCE(st."group", '') = 'canceled' THEN 2
                ELSE 0
              END,
              i.completed_at DESC,
              CASE WHEN COALESCE(st."group", '') = 'canceled' THEN i.updated_at END DESC,
              i.position ASC, i.created_at DESC, i.rowid ASC`,
      params: [],
    };
  }
  if (filter.urgentFirst) {
    return {
      sql: `ORDER BY CASE i.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2
                WHEN 'low' THEN 3 ELSE 4 END, i.position ASC, i.created_at DESC, i.rowid ASC`,
      params: [],
    };
  }
  if (typeof filter.parentId === "string") {
    return {
      sql: "ORDER BY (i.sibling_position IS NULL) ASC, i.sibling_position ASC, i.created_at ASC, i.rowid ASC",
      params: [],
    };
  }
  return { sql: "ORDER BY i.position ASC, i.created_at DESC, i.rowid ASC", params: [] };
}

export function listItems(ctx: CoreContext, filter: ListItemsFilter = {}): Item[] {
  const { where, params } = buildItemFilterClauses(ctx, filter);
  const limit = Math.max(1, Math.min(filter.limit ?? 200, 10000));
  const offset = Math.max(0, filter.offset ?? 0);
  const respectAgentsVisibility = filter.includeDisabledAgents !== true;
  const agentAccess = respectAgentsVisibility ? getAgentAccess(ctx) : null;
  const agentsEnabledSql = agentAccess ? buildAgentScopeSql(agentAccess.scope, "i.space_id") : null;
  const orderBy = itemOrderBy(filter, agentsEnabledSql);
  const rows = ctx.conn.db
    .prepare(
      `SELECT ${ITEM_COLUMNS_SQL}
       FROM items i
       LEFT JOIN spaces s ON s.id = i.space_id
       LEFT JOIN statuses st ON st.id = i.status_id
       LEFT JOIN items parent ON parent.id = i.parent_id
       ${where}
       ${orderBy.sql}
       LIMIT ? OFFSET ?`,
    )
    .all(...params, ...orderBy.params, limit, offset) as unknown as ItemRow[];
  const items = rows.map(mapItemRow);
  if (!agentAccess) return items;
  return items.map((item) =>
    item.waitingOn === "agent" && !agentAccess.canAccessSpace(item.spaceId)
      ? { ...item, waitingOn: null, waitingNote: null }
      : item,
  );
}

export function listAllItemsForExport(
  ctx: CoreContext,
  options: { includeArchived?: boolean } = {},
): Item[] {
  const { where, params } = buildItemFilterClauses(ctx, {
    includeArchived: options.includeArchived ?? false,
    includeDisabledAgents: true,
  });
  const rows = ctx.conn.db
    .prepare(
      `SELECT ${ITEM_COLUMNS_SQL}
       FROM items i
       LEFT JOIN spaces s ON s.id = i.space_id
       LEFT JOIN statuses st ON st.id = i.status_id
       LEFT JOIN items parent ON parent.id = i.parent_id
       ${where}
       ORDER BY i.position ASC, i.created_at DESC`,
    )
    .all(...params) as unknown as ItemRow[];
  return rows.map(mapItemRow);
}

export function listSubtasks(ctx: CoreContext, parentId: string): Item[] {
  return listItems(ctx, { parentId, limit: 200 });
}

/** Walks `parent_id` up to the root (guarded against cycles) and returns root-first ancestors. */
export function listItemAncestors(ctx: CoreContext, itemId: string): ItemAncestor[] {
  const start = getItem(ctx, itemId);
  if (!start?.parentId) return [];
  const ancestors: ItemAncestor[] = [];
  const visited = new Set<string>([itemId]);
  let cursor: string | null = start.parentId;
  while (cursor !== null) {
    if (visited.has(cursor)) break;
    visited.add(cursor);
    const parent = getItem(ctx, cursor);
    if (!parent) break;
    ancestors.push({ id: parent.id, title: parent.title });
    cursor = parent.parentId;
  }
  ancestors.reverse();
  return ancestors;
}

export function getSubtaskCounts(
  ctx: CoreContext,
  parentIds: readonly string[],
): Record<string, SubtaskCount> {
  if (parentIds.length === 0) return {};
  const unique = Array.from(new Set(parentIds));
  const counts: Record<string, SubtaskCount> = {};
  for (let start = 0; start < unique.length; start += 400) {
    const chunk = unique.slice(start, start + 400);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = ctx.conn.db
      .prepare(
        `SELECT i.parent_id,
                COUNT(*) AS total,
                SUM(CASE WHEN i.completed_at IS NOT NULL OR st."group" = 'done' THEN 1 ELSE 0 END) AS completed
         FROM items i
         LEFT JOIN spaces s ON s.id = i.space_id
         LEFT JOIN statuses st ON st.id = i.status_id
         WHERE i.deleted_at IS NULL
           AND (i.archived_at IS NULL OR i.completed_at IS NOT NULL)
           AND (i.space_id IS NULL OR s.deleted_at IS NULL)
           AND (st."group" IS NULL OR st."group" != 'canceled')
           AND i.parent_id IN (${placeholders})
         GROUP BY i.parent_id`,
      )
      .all(...chunk) as Array<{ parent_id: string; total: number; completed: number }>;

    for (const row of rows) {
      counts[row.parent_id] = {
        total: row.total,
        completed: row.completed ?? 0,
      };
    }
  }
  return counts;
}

export function getActiveBlockerCounts(
  ctx: CoreContext,
  itemIds: readonly string[],
): Record<string, number> {
  if (itemIds.length === 0) return {};
  const unique = Array.from(new Set(itemIds));
  const counts: Record<string, number> = {};
  const CHUNK = 400;
  for (let i = 0; i < unique.length; i += CHUNK) {
    const slice = unique.slice(i, i + CHUNK);
    const placeholders = slice.map(() => "?").join(", ");
    const rows = ctx.conn.db
      .prepare(
        `SELECT i.id AS item_id, COUNT(DISTINCT b.id) AS active_count
         FROM items i
         JOIN json_each(i.blocked_by_ids_json) jb
         JOIN items b ON b.id = jb.value
         LEFT JOIN spaces bsp ON bsp.id = b.space_id
         LEFT JOIN statuses bst ON bst.id = b.status_id
         WHERE i.id IN (${placeholders})
           AND i.deleted_at IS NULL
           AND i.blocked_by_ids_json != '[]'
           AND b.deleted_at IS NULL
           AND b.archived_at IS NULL
           AND b.completed_at IS NULL
           AND (b.space_id IS NULL OR (bsp.deleted_at IS NULL AND bsp.archived_at IS NULL))
           AND (bst."group" IS NULL OR bst."group" NOT IN ('done', 'canceled'))
         GROUP BY i.id`,
      )
      .all(...slice) as Array<{ item_id: string; active_count: number }>;
    for (const row of rows) {
      if (row.active_count > 0) {
        counts[row.item_id] = row.active_count;
      }
    }
  }
  return counts;
}

/**
 * Counts distinct open, non-archived downstream items blocked by each open item in `itemIds`
 * (powers the calm "Unblocks N" upstream leverage badge across Today, Spaces, and Smart Views).
 */
export function getActiveBlockingCounts(
  ctx: CoreContext,
  itemIds: readonly string[],
): Record<string, number> {
  if (itemIds.length === 0) return {};
  const unique = Array.from(new Set(itemIds));
  const counts: Record<string, number> = {};
  const CHUNK = 400;
  for (let i = 0; i < unique.length; i += CHUNK) {
    const slice = unique.slice(i, i + CHUNK);
    const placeholders = slice.map(() => "?").join(", ");
    const rows = ctx.conn.db
      .prepare(
        `WITH blocked_items AS MATERIALIZED (
           SELECT d.id, d.blocked_by_ids_json
           FROM items d
           LEFT JOIN spaces dsp ON dsp.id = d.space_id
           LEFT JOIN statuses dst ON dst.id = d.status_id
           WHERE d.deleted_at IS NULL
             AND d.archived_at IS NULL
             AND d.completed_at IS NULL
             AND d.blocked_by_ids_json != '[]'
             AND (d.space_id IS NULL OR (dsp.deleted_at IS NULL AND dsp.archived_at IS NULL))
             AND (dst."group" IS NULL OR dst."group" NOT IN ('done', 'canceled'))
         )
         SELECT b.id AS blocker_id, COUNT(DISTINCT bi.id) AS blocking_count
         FROM blocked_items bi
         JOIN json_each(bi.blocked_by_ids_json) jb
         JOIN items b ON b.id = jb.value
         LEFT JOIN spaces bsp ON bsp.id = b.space_id
         LEFT JOIN statuses bst ON bst.id = b.status_id
         WHERE b.id IN (${placeholders})
           AND b.deleted_at IS NULL
           AND b.archived_at IS NULL
           AND b.completed_at IS NULL
           AND (b.space_id IS NULL OR (bsp.deleted_at IS NULL AND bsp.archived_at IS NULL))
           AND (bst."group" IS NULL OR bst."group" NOT IN ('done', 'canceled'))
         GROUP BY b.id`,
      )
      .all(...slice) as Array<{ blocker_id: string; blocking_count: number }>;
    for (const row of rows) {
      if (row.blocking_count > 0) {
        counts[row.blocker_id] = row.blocking_count;
      }
    }
  }
  return counts;
}

export function listBlockedByItems(ctx: CoreContext, item: Item): Item[] {
  if (item.blockedByIds.length === 0) return [];
  const uniqueIds = Array.from(new Set(item.blockedByIds));
  const byId = new Map<string, Item>();
  for (let start = 0; start < uniqueIds.length; start += 400) {
    const chunk = uniqueIds.slice(start, start + 400);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = ctx.conn.db
      .prepare(
        `SELECT ${ITEM_COLUMNS_SQL}
         FROM items i
         LEFT JOIN spaces s ON s.id = i.space_id
         WHERE i.id IN (${placeholders})
           AND i.deleted_at IS NULL
           AND i.archived_at IS NULL
           AND (i.space_id IS NULL OR (s.deleted_at IS NULL AND s.archived_at IS NULL))`,
      )
      .all(...chunk) as unknown as ItemRow[];
    for (const row of rows) {
      byId.set(row.id, mapItemRow(row));
    }
  }
  const result: Item[] = [];
  for (const bid of item.blockedByIds) {
    const blocker = byId.get(bid);
    if (blocker) result.push(blocker);
  }
  return result;
}

export function listBlockingItems(ctx: CoreContext, itemId: string): Item[] {
  const rows = ctx.conn.db
    .prepare(
      `SELECT ${ITEM_COLUMNS_SQL}
       FROM items i
       LEFT JOIN spaces sp ON sp.id = i.space_id
       WHERE i.deleted_at IS NULL
         AND i.archived_at IS NULL
         AND i.blocked_by_ids_json != '[]'
         AND (i.space_id IS NULL OR (sp.deleted_at IS NULL AND sp.archived_at IS NULL))
         AND EXISTS (SELECT 1 FROM json_each(i.blocked_by_ids_json) WHERE value = ?)
       ORDER BY (i.completed_at IS NOT NULL) ASC, i.position ASC, i.created_at DESC
       LIMIT 100`,
    )
    .all(itemId) as unknown as ItemRow[];
  return rows.map(mapItemRow);
}

export function getItemRaw(ctx: CoreContext, id: string): Item | null {
  const row = ctx.conn.db
    .prepare(`SELECT ${ITEM_COLUMNS_SQL} FROM items i WHERE i.id = ?`)
    .get(id) as unknown as ItemRow | undefined;
  return row ? mapItemRow(row) : null;
}

export function getItem(ctx: CoreContext, id: string): Item | null {
  const item = getItemRaw(ctx, id);
  if (!item || item.deletedAt !== null) return null;
  if (item.spaceId && !ctx.getSpace(item.spaceId)) return null;
  return item;
}

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

function assertAgentCanReferenceItemFields(
  ctx: CoreContext,
  refs: {
    statusId?: string | null;
    listId?: string | null;
    cycleId?: string | null;
    labelIds?: readonly string[];
    addLabelIds?: readonly string[];
    removeLabelIds?: readonly string[];
    blockedByIds?: readonly string[];
  },
): void {
  if (refs.statusId) {
    const row = ctx.conn.db
      .prepare("SELECT space_id FROM statuses WHERE id = ?")
      .get(refs.statusId) as { space_id: string } | undefined;
    if (row) ctx.assertAgentsAllowedForAgent(row.space_id);
  }
  if (refs.listId) {
    const list = ctx.getList(refs.listId);
    if (list) ctx.assertAgentsAllowedForAgent(list.spaceId);
  }
  if (refs.cycleId) {
    const cyc = ctx.getCycle(refs.cycleId);
    if (cyc) ctx.assertAgentsAllowedForAgent(cyc.spaceId);
  }
  for (const list of [refs.labelIds, refs.addLabelIds, refs.removeLabelIds]) {
    if (!list) continue;
    for (const labelId of list) {
      const label = getLabel(ctx, labelId);
      if (label && label.spaceId !== null) {
        ctx.assertAgentsAllowedForAgent(label.spaceId);
      }
    }
  }
  if (refs.blockedByIds) {
    for (const blockerId of refs.blockedByIds) {
      const blocker = getItem(ctx, blockerId);
      if (blocker) ctx.assertAgentsAllowedForAgent(blocker.spaceId);
    }
  }
}

/** Whether an item came from an imported calendar connector (whose clock time comes from the calendar). */
export function isCalendarSyncedItem(item: Pick<Item, "meta" | "externalRef">): boolean {
  return (
    (typeof item.meta.connector === "string" && item.meta.connector.toLowerCase() === "ics") ||
    (typeof item.externalRef === "string" && item.externalRef.toLowerCase().startsWith("ics:"))
  );
}

function validateAndNormalizeRepeatRule(rule: RepeatRule | null | undefined): RepeatRule | null {
  if (rule === null || rule === undefined) return null;
  const checked = validateRepeatRule(rule);
  if (!checked.ok) {
    throw new B4WorkError("VALIDATION", checked.error);
  }
  return checked.value;
}

export function createItem(
  ctx: CoreContext,
  input: CreateItemInput,
  options: MutationOptions = {},
): Item {
  return createItemInternal(ctx, input, options);
}

function createItemInternal(
  ctx: CoreContext,
  input: CreateItemInput,
  options: MutationOptions = {},
  internal: { preserveExistingRepeatRule?: boolean; preserveExistingFields?: boolean } = {},
): Item {
  return ctx.conn.transaction(() => {
    assertAgentItemCreateFields(input, options);
    const id = resolveEntityId(
      input.id,
      (candidate) => Boolean(getItemRaw(ctx, candidate)),
      "item",
    );
    const now = ctx.nowIso();

    let parsedScheduledFor: string | null = null;
    let parsedInlineStartTime: string | null = null;
    if (input.scheduledFor !== undefined && input.scheduledFor !== null) {
      const parsed = parseScheduledForInput(input.scheduledFor);
      if (!parsed) {
        throw new B4WorkError(
          "VALIDATION",
          `"${input.scheduledFor}" isn't a valid date. Use YYYY-MM-DD or YYYY-MM-DDTHH:MM, such as 2026-12-30 or 2026-12-30T14:30.`,
        );
      }
      parsedScheduledFor = parsed.dateKey;
      parsedInlineStartTime = parsed.startTime;
    }

    let explicitStartTime: string | null | undefined;
    if (input.startTime !== undefined) {
      if (input.startTime === null) {
        explicitStartTime = null;
      } else {
        const normalized = normalizeStartTime(input.startTime);
        if (!normalized) {
          throw new B4WorkError("VALIDATION", "Use a 24-hour time such as 14:30.");
        }
        explicitStartTime = normalized;
      }
    } else if (parsedInlineStartTime !== null) {
      explicitStartTime = parsedInlineStartTime;
    }

    const { scheduledFor, waitingOn } = reconcileScheduleAndWaiting(
      { scheduledFor: null, waitingOn: null },
      { scheduledFor: parsedScheduledFor, waitingOn: input.waitingOn ?? null },
    );

    if (input.parentId !== undefined && input.parentId !== null && input.parentId.trim() === "") {
      throw new B4WorkError("VALIDATION", "Parent item ID cannot be empty.");
    }
    let parentForSpace: Item | null = null;
    if (input.parentId) {
      parentForSpace = getItem(ctx, input.parentId);
    }
    let resolvedList: SpaceList | null = null;
    const explicitListId =
      typeof input.listId === "string" && input.listId.trim().length > 0 ? input.listId : null;
    if (explicitListId !== null) {
      resolvedList = ctx.getList(explicitListId);
      if (resolvedList && options.actor?.type === "agent" && !options.humanApproved) {
        ctx.assertAgentsAllowedForAgent(resolvedList.spaceId);
      }
    } else if (input.listId === undefined && parentForSpace?.listId) {
      const inheritedList = ctx.getList(parentForSpace.listId);
      if (inheritedList && inheritedList.spaceId === parentForSpace.spaceId) {
        resolvedList = inheritedList;
      }
    }

    const explicitSpaceId =
      typeof input.spaceId === "string" && input.spaceId.trim().length > 0 ? input.spaceId : null;
    const isUntargetedSpace = explicitSpaceId === null && !parentForSpace && !resolvedList;
    const targetSpaceCandidate =
      explicitSpaceId ??
      parentForSpace?.spaceId ??
      resolvedList?.spaceId ??
      peekDefaultSpaceId(ctx);

    if (options.actor?.type === "agent" && !options.humanApproved) {
      if (isUntargetedSpace) {
        assertAgentsAllowedForUntargetedAgent(ctx, targetSpaceCandidate);
      } else {
        ctx.assertAgentsAllowedForAgent(targetSpaceCandidate);
      }
      if (parentForSpace) ctx.assertAgentsAllowedForAgent(parentForSpace.spaceId);
      assertAgentCanReferenceItemFields(ctx, {
        statusId: input.statusId,
        listId: input.listId,
        cycleId: input.cycleId,
        labelIds: input.labelIds,
        blockedByIds: input.blockedByIds,
      });
      assertSpaceNotArchivedForAgent(ctx, targetSpaceCandidate, options);
    }

    if (explicitListId !== null && !resolvedList) {
      throw new B4WorkError("NOT_FOUND", `List not found: ${explicitListId}`);
    }

    if (input.parentId) {
      assertValidParent(ctx, id, input.parentId);
    }
    if (parentForSpace && input.spaceId !== undefined && input.spaceId !== parentForSpace.spaceId) {
      throw crossSpaceSubtaskError(ctx, parentForSpace.spaceId);
    }
    if ((explicitSpaceId !== null || parentForSpace !== null) && input.listId === null) {
      throw new B4WorkError("VALIDATION", "Every item must belong to a List.");
    }

    let spaceId: string;
    if (parentForSpace) {
      spaceId = parentForSpace.spaceId;
    } else if (explicitSpaceId !== null) {
      if (!ctx.getSpace(explicitSpaceId)) {
        throw new B4WorkError("NOT_FOUND", `Space not found: ${explicitSpaceId}`);
      }
      spaceId = explicitSpaceId;
    } else if (resolvedList) {
      spaceId = resolvedList.spaceId;
    } else {
      // Untargeted capture: undecided Intake captures go to the configured Inbox list; explicit
      // tasks, scheduled items, or items already waiting on someone/date go to the default
      // non-inbox list so unscheduling or clearing waitingOn later never clutters Intake.
      const isUntargetedIntake =
        scheduledFor === null &&
        waitingOn !== "date" &&
        (input.type === "intake" || (input.type === undefined && waitingOn === null));
      const target = isUntargetedIntake ? ensureInboxList(ctx) : ensureDefaultList(ctx);
      spaceId = target.space.id;
      resolvedList = target.list;
    }

    if (options.actor?.type === "agent" && !options.humanApproved) {
      if (isUntargetedSpace) {
        assertAgentsAllowedForUntargetedAgent(ctx, spaceId);
      } else {
        ctx.assertAgentsAllowedForAgent(spaceId);
      }
      assertSpaceNotArchivedForAgent(ctx, spaceId, options);
    }

    if (resolvedList && resolvedList.spaceId !== spaceId) {
      throw new B4WorkError("VALIDATION", "Choose a list from the same Space as this item.");
    }
    if (!resolvedList && parentForSpace?.listId) {
      const parentList = ctx.getList(parentForSpace.listId);
      if (parentList && parentList.spaceId === spaceId) {
        resolvedList = parentList;
      }
    }
    if (!resolvedList) {
      const defaultListId = resolveDefaultListIdForSpace(ctx, spaceId);
      resolvedList = defaultListId
        ? ctx.getList(defaultListId)
        : ctx.getDefaultListForSpace(spaceId);
      if (!resolvedList) {
        throw new B4WorkError("VALIDATION", "This Space has no list yet.");
      }
    }
    const listId = resolvedList.id;

    // Intake membership is driven strictly by listId === inboxListId (unscheduled, non-Later),
    // so legacy `type: "intake"` normalizes to `"task"`.
    const type: ItemType = !input.type || input.type === "intake" ? "task" : input.type;

    const isSubtask = Boolean(input.parentId);
    const spaceForStatus = spaceId ? ctx.getSpace(spaceId) : null;
    const usePlainSubtaskStatus = isSubtask && !usesSpaceStatusesForSubtasks(spaceForStatus);
    const { statusId } = resolveStatusForSpace(
      ctx,
      spaceId,
      input.statusId ?? null,
      null,
      false,
      false,
      usePlainSubtaskStatus,
    );
    const completedAt = statusId && getStatusGroup(ctx, statusId) === "done" ? now : null;

    const position = input.position ?? nextPositionInBucket(ctx, spaceId, statusId);
    const siblingPosition = input.parentId
      ? (input.siblingPosition ?? nextSiblingPosition(ctx, input.parentId))
      : null;

    const cycleId = input.cycleId ?? null;
    if (cycleId !== null) {
      ctx.assertModuleEnabled("cycles", spaceId);
      const cyc = ctx.getCycle(cycleId);
      if (!cyc) throw new B4WorkError("NOT_FOUND", `Cycle not found: ${cycleId}`);
      if (spaceId === null || cyc.spaceId !== spaceId) {
        throw new B4WorkError("VALIDATION", "Choose a cycle from the same Space as this item.");
      }
    }

    const labelIds =
      input.labelIds !== undefined ? validateLabelIdsForSpace(ctx, input.labelIds, spaceId) : [];

    const blockedByIds =
      input.blockedByIds !== undefined ? validateBlockedByIds(ctx, id, input.blockedByIds) : [];

    const isUntrustedAgent = options.actor?.type === "agent" && !options.allowInternalAgentFields;
    const source: ItemSource = isUntrustedAgent
      ? "agent"
      : (input.source ?? (options.actor?.type === "agent" ? "agent" : "user"));
    const externalRef = isUntrustedAgent ? null : (input.externalRef ?? null);
    const holder = externalRef !== null ? getActiveExternalItem(ctx, source, externalRef) : null;
    if (holder) {
      if (options.actor?.type === "agent" && !ctx.canAgentAccessSpace(holder.spaceId)) {
        throw new B4WorkError(
          "CONFLICT",
          `An item already uses the external reference "${externalRef}".`,
        );
      }
      throw new B4WorkError(
        "CONFLICT",
        `"${holder.title}" already uses the external reference "${externalRef}"`,
        { itemId: holder.id },
      );
    }

    const waitingNote = waitingOn === null ? null : (input.waitingNote ?? null);
    const allowAppSchemes = (options.actor?.type ?? "user") === "user";
    const rawMeta = normalizeItemMeta(input.meta, { allowAppSchemes });
    let meta = rawMeta;
    if (explicitStartTime !== undefined) {
      if (explicitStartTime === null) {
        const { startTime: _omitStartTime, ...restMeta } = meta;
        meta = restMeta;
      } else {
        meta = { ...meta, startTime: explicitStartTime };
      }
    }
    if (waitingOn !== null && meta.waitingSince === undefined) {
      meta = { ...meta, waitingSince: now };
    } else if (waitingOn === null && "waitingSince" in meta) {
      const { waitingSince: _omitWaitingSince, ...restMeta } = meta;
      meta = restMeta;
    }

    const parentId = input.parentId ?? null;
    const repeatRule =
      internal.preserveExistingRepeatRule && input.repeatRule
        ? input.repeatRule
        : validateAndNormalizeRepeatRule(input.repeatRule);
    if (repeatRule !== null && parentId !== null) {
      throw new B4WorkError(
        "VALIDATION",
        "Subtasks can't repeat on their own. Put the repeat on the parent item, or make this subtask an item of its own first.",
      );
    }

    let daySlot: DaySlot | null = input.daySlot ?? null;
    const isCalendarItem = isCalendarSyncedItem({ meta, externalRef });
    if (scheduledFor === null) {
      daySlot = null;
      if ("startTime" in meta) {
        const { startTime: _omitStartTime, ...restMeta } = meta;
        meta = restMeta;
      }
    } else if (
      daySlot !== null &&
      explicitStartTime === undefined &&
      !isCalendarItem &&
      "startTime" in meta
    ) {
      const { startTime: _omitStartTime, ...restMeta } = meta;
      meta = restMeta;
    }

    const fields =
      input.fields === undefined
        ? {}
        : internal.preserveExistingFields
          ? { ...input.fields }
          : validateCustomFieldValues(ctx, spaceId, input.fields, { omitNulls: true });

    const item: Item = {
      id,
      spaceId,
      type,
      title: input.title,
      description: input.description ?? "",
      statusId,
      priority: input.priority ?? "none",
      waitingOn,
      waitingNote,
      agentRef: input.agentRef ?? null,
      repeatRule,
      listId,
      cycleId,
      labelIds,
      blockedByIds,
      scheduledFor,
      dueAt: normalizeItemDueAt(input.dueAt),
      estimatedMinutes: input.estimatedMinutes ?? null,
      daySlot,
      parentId,
      position,
      siblingPosition,
      fields,
      meta,
      source,
      externalRef,
      version: 1,
      completedAt,
      archivedAt: null,
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    ctx.conn.db
      .prepare(
        `INSERT INTO items
          (id, space_id, type, title, description, status_id, priority,
           waiting_on, waiting_note, agent_ref, repeat_rule_json, list_id, cycle_id, label_ids_json,
           blocked_by_ids_json, scheduled_for, due_at, estimated_minutes, day_slot,
           parent_id, position, sibling_position, fields_json, meta_json,
           source, external_ref, version, completed_at, archived_at, deleted_at,
           created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, NULL, NULL, ?, ?)`,
      )
      .run(
        item.id,
        item.spaceId,
        item.type,
        item.title,
        item.description,
        item.statusId,
        item.priority,
        item.waitingOn,
        item.waitingNote,
        item.agentRef,
        item.repeatRule ? JSON.stringify(item.repeatRule) : null,
        item.listId ?? null,
        item.cycleId,
        JSON.stringify(item.labelIds),
        JSON.stringify(item.blockedByIds),
        item.scheduledFor,
        item.dueAt,
        item.estimatedMinutes,
        item.daySlot,
        item.parentId,
        item.position,
        item.siblingPosition ?? null,
        JSON.stringify(item.fields),
        JSON.stringify(item.meta),
        item.source,
        item.externalRef,
        item.completedAt,
        item.createdAt,
        item.updatedAt,
      );

    const currentInboxListId = readInboxListId(ctx);
    const createdInIntake =
      currentInboxListId !== null &&
      item.listId === currentInboxListId &&
      item.scheduledFor === null &&
      item.waitingOn !== "date" &&
      item.parentId === null;

    ctx.recordEvent({
      options,
      action: "item.created",
      entityType: "item",
      entityId: id,
      summary: createdInIntake ? `Added "${item.title}" to Intake` : `Added "${item.title}"`,
      patchBefore: null,
      patchAfter: item as unknown as Record<string, unknown>,
    });

    if (options.actor?.type === "agent") {
      recordAgentItemRead(ctx, id, options.actor.id);
      if (item.parentId !== null) {
        recordAgentSign(ctx, item.parentId, options);
      }
    }

    return { ...item, parentTitle: parentForSpace?.title ?? null };
  });
}

interface UpdateItemCascadeOptions {
  fromParent?: boolean;
  skipParentDetach?: boolean;
}

export function collectDescendantSubtasks(ctx: CoreContext, parentId: string): Item[] {
  const descendants: Item[] = [];
  const queue: string[] = [parentId];
  const visited = new Set<string>([parentId]);
  while (queue.length > 0) {
    const curId = queue.shift();
    if (!curId) break;
    const childRows = ctx.conn.db
      .prepare(
        `SELECT ${ITEM_COLUMNS_SQL}
         FROM items i
         LEFT JOIN spaces s ON s.id = i.space_id
         WHERE i.parent_id = ?
           AND i.deleted_at IS NULL
           AND (i.space_id IS NULL OR s.deleted_at IS NULL)
         ORDER BY (i.sibling_position IS NULL) ASC, i.sibling_position ASC, i.created_at ASC, i.rowid ASC`,
      )
      .all(curId) as unknown as ItemRow[];
    for (const r of childRows) {
      if (visited.has(r.id)) continue;
      visited.add(r.id);
      descendants.push(mapItemRow(r));
      queue.push(r.id);
    }
  }
  return descendants;
}

export function createItemUpdateEffects(): ItemUpdateEffects {
  return {
    affectedSubtasks: 0,
    movedPagesCount: 0,
    droppedLabels: [],
    droppedCycleName: null,
    droppedCycles: [],
    detachedFromParentTitle: null,
    archivedBecauseNoCanceledStatus: false,
    endedRepeat: false,
    endedRepeatCount: 0,
    endedRepeatIds: new Set<string>(),
    openSubtaskIds: [],
  };
}

/**
 * Whether an item currently has a live repeat that will spawn a next occurrence when completed:
 * it has a `repeatRule` and is still open (not completed, not archived, and not done/canceled).
 */
export function hasLiveRepeat(ctx: CoreContext, item: Item): boolean {
  if (item.repeatRule === null) return false;
  if (item.completedAt !== null || item.archivedAt !== null) return false;
  if (item.statusId !== null) {
    const group = getStatusGroup(ctx, item.statusId);
    if (group === "done" || group === "canceled") return false;
  }
  return true;
}

function recordEndedRepeat(
  target: ItemUpdateEffects | undefined,
  itemId: string,
  isDirectTarget: boolean,
): void {
  if (!target) return;
  if (isDirectTarget) {
    target.endedRepeat = true;
  }
  if (target.endedRepeatIds) {
    if (!target.endedRepeatIds.has(itemId)) {
      target.endedRepeatIds.add(itemId);
      target.endedRepeatCount = target.endedRepeatIds.size;
    }
  } else {
    target.endedRepeatCount = (target.endedRepeatCount ?? 0) + 1;
  }
}

function isItemOpen(ctx: CoreContext, item: Item): boolean {
  if (item.completedAt !== null) return false;
  if (item.statusId === null) return true;
  const group = getStatusGroup(ctx, item.statusId);
  return group !== "done" && group !== "canceled";
}

function mergeItemMoveEffects(
  target: ItemUpdateEffects,
  delta: {
    movedPagesCount?: number;
    droppedLabels?: readonly string[];
    droppedCycles?: readonly string[];
  },
): void {
  if (delta.movedPagesCount && delta.movedPagesCount > 0) {
    target.movedPagesCount = (target.movedPagesCount ?? 0) + delta.movedPagesCount;
  }
  if (delta.droppedLabels && delta.droppedLabels.length > 0) {
    if (!target.droppedLabels) target.droppedLabels = [];
    for (const name of delta.droppedLabels) {
      if (!target.droppedLabels.includes(name)) target.droppedLabels.push(name);
    }
  }
  if (delta.droppedCycles && delta.droppedCycles.length > 0) {
    if (!target.droppedCycles) target.droppedCycles = [];
    for (const name of delta.droppedCycles) {
      if (!target.droppedCycles.includes(name)) target.droppedCycles.push(name);
    }
    if (!target.droppedCycleName) {
      target.droppedCycleName = target.droppedCycles[0] ?? null;
    }
  }
}

/**
 * Remaps custom field values across Spaces by `(field name, kind)` instead of raw keys.
 * Values with no matching field in the destination Space are kept aside under a reserved
 * `~<spaceId>:<key>` key so they never bleed into unrelated fields and return automatically
 * if the item moves back (or moves to another Space with a matching field).
 */
function remapItemFieldsForSpaceMove(
  ctx: CoreContext,
  existingFields: Record<string, unknown>,
  fromSpaceId: string | null,
  toSpaceId: string | null,
): Record<string, unknown> {
  const entries = Object.entries(existingFields);
  if (entries.length === 0) return existingFields;

  const fromActiveByKey = new Map<string, FieldDefinition>(
    fromSpaceId !== null ? listFieldDefinitions(ctx, fromSpaceId).map((def) => [def.key, def]) : [],
  );
  const toActiveDefs = toSpaceId !== null ? listFieldDefinitions(ctx, toSpaceId) : [];
  const toActiveByNameKind = new Map<string, FieldDefinition>(
    toActiveDefs.map((def) => [`${def.label.trim().toLowerCase()}::${def.type}`, def]),
  );

  const originActiveCache = new Map<string, Map<string, FieldDefinition>>();
  const getOriginActiveByKey = (spaceId: string): Map<string, FieldDefinition> => {
    let cached = originActiveCache.get(spaceId);
    if (!cached) {
      cached = new Map(listFieldDefinitions(ctx, spaceId).map((def) => [def.key, def]));
      originActiveCache.set(spaceId, cached);
    }
    return cached;
  };

  const remapped: Record<string, unknown> = {};
  const directEntries: Array<[string, unknown]> = [];
  const stashedEntries: Array<[string, unknown]> = [];
  for (const [k, v] of entries) {
    if (v === null || v === undefined) continue;
    if (isStashedFieldKey(k)) stashedEntries.push([k, v]);
    else directEntries.push([k, v]);
  }

  // Pass 1: active values from the source Space win over older stashed values
  for (const [k, v] of directEntries) {
    if (fromSpaceId === null) {
      remapped[makeStashedFieldKey("none", k)] = v;
      continue;
    }
    const srcDef = fromActiveByKey.get(k);
    if (srcDef && toSpaceId !== null) {
      const destDef = toActiveByNameKind.get(
        `${srcDef.label.trim().toLowerCase()}::${srcDef.type}`,
      );
      if (destDef) {
        remapped[destDef.key] = v;
        continue;
      }
    }
    remapped[makeStashedFieldKey(fromSpaceId, k)] = v;
  }

  // Pass 2: restore stashed values returning home, or promote to a matching field in the new Space
  for (const [k, v] of stashedEntries) {
    const parsed = parseStashedFieldKey(k);
    if (!parsed) {
      remapped[k] = v;
      continue;
    }
    const { spaceId: originSpaceId, fieldKey: originKey } = parsed;
    if (toSpaceId !== null && originSpaceId === toSpaceId) {
      if (!Object.hasOwn(remapped, originKey)) {
        remapped[originKey] = v;
      }
      continue;
    }
    if (toSpaceId !== null && originSpaceId !== "none") {
      const originDef = getOriginActiveByKey(originSpaceId).get(originKey);
      if (originDef) {
        const destDef = toActiveByNameKind.get(
          `${originDef.label.trim().toLowerCase()}::${originDef.type}`,
        );
        if (destDef) {
          if (!Object.hasOwn(remapped, destDef.key)) {
            remapped[destDef.key] = v;
          }
          continue;
        }
      }
    }
    remapped[k] = v;
  }

  return remapped;
}

/** Moves a subtask along with its parent without detaching it or recursing into its own subtasks. */
export function moveSubtaskWithParent(
  ctx: CoreContext,
  subtaskId: string,
  nextSpaceId: string,
  options: MutationOptions = {},
): Item {
  return updateItemInternal(ctx, subtaskId, { spaceId: nextSpaceId }, options, {
    fromParent: true,
  });
}

function describeItemUpdateSummary(
  ctx: CoreContext,
  params: {
    existing: Item;
    updated: Item;
    patchAfter: Record<string, unknown>;
    prevStatusGroup: StatusGroup | null;
    nextStatusGroup: StatusGroup | null;
    transitionedToArchived: boolean;
    transitionedToUnarchived: boolean;
    transitionedToCanceled: boolean;
    transitionedToDone: boolean;
    spaceChanged: boolean;
    todayKey: string;
  },
): string {
  const {
    existing,
    updated,
    patchAfter,
    prevStatusGroup,
    nextStatusGroup,
    transitionedToArchived,
    transitionedToUnarchived,
    transitionedToCanceled,
    transitionedToDone,
    spaceChanged,
    todayKey,
  } = params;
  const title = updated.title;

  if (transitionedToArchived) {
    return `Archived "${title}"`;
  }
  if (transitionedToUnarchived) {
    return `Brought "${title}" back from the archive`;
  }
  if (transitionedToCanceled) {
    return `Canceled "${title}"`;
  }
  if (transitionedToDone) {
    return `Finished "${title}"`;
  }
  const transitionedToReopened =
    (existing.completedAt !== null && updated.completedAt === null) ||
    (prevStatusGroup === "canceled" &&
      nextStatusGroup !== "canceled" &&
      nextStatusGroup !== "done");
  if (transitionedToReopened) {
    return `Reopened "${title}"`;
  }
  if (spaceChanged) {
    const destSpace = ctx.getSpace(updated.spaceId);
    if (destSpace) return `Moved "${title}" to ${destSpace.name}`;
  }
  if ("listId" in patchAfter && updated.listId) {
    const destList = ctx.getList(updated.listId);
    if (destList) return `Moved "${title}" to ${destList.name}`;
  }
  if ("scheduledFor" in patchAfter && updated.scheduledFor !== null) {
    return `Planned "${title}" for ${formatHumanDateKey(updated.scheduledFor, todayKey)}`;
  }
  if ("waitingOn" in patchAfter && updated.waitingOn === "date" && updated.scheduledFor === null) {
    return `Put off "${title}" to Later`;
  }
  if ("title" in patchAfter) {
    return `Renamed "${title}"`;
  }
  if ("description" in patchAfter) {
    return `Changed the notes of "${title}"`;
  }
  return `Changed "${title}"`;
}

export function updateItem(
  ctx: CoreContext,
  id: string,
  patch: UpdateItemInput,
  options: MutationOptions = {},
): Item {
  return updateItemInternal(ctx, id, patch, options);
}

function updateItemInternal(
  ctx: CoreContext,
  id: string,
  patch: UpdateItemInput,
  options: MutationOptions = {},
  cascade: UpdateItemCascadeOptions = {},
): Item {
  return ctx.conn.transaction(() => {
    if (!cascade.fromParent) {
      assertAgentItemUpdateFields(patch, options);
    }
    const existing = getItem(ctx, id);
    if (!existing) throw new B4WorkError("NOT_FOUND", `Item not found: ${id}`);

    if (
      patch.spaceId !== undefined &&
      (typeof patch.spaceId !== "string" || patch.spaceId.trim().length === 0)
    ) {
      throw new B4WorkError("VALIDATION", "Every item must belong to a Space.");
    }
    if (
      patch.listId !== undefined &&
      (typeof patch.listId !== "string" || patch.listId.trim().length === 0)
    ) {
      throw new B4WorkError("VALIDATION", "Every item must belong to a List.");
    }

    const nextSpaceId = patch.spaceId !== undefined ? patch.spaceId : existing.spaceId;
    if (options.actor?.type === "agent" && !options.humanApproved) {
      ctx.assertAgentsAllowedForAgent(existing.spaceId);
      if (nextSpaceId !== existing.spaceId) {
        ctx.assertAgentsAllowedForAgent(nextSpaceId);
      }
      if (patch.parentId !== undefined && patch.parentId !== null) {
        const parent = getItem(ctx, patch.parentId);
        if (parent) ctx.assertAgentsAllowedForAgent(parent.spaceId);
      }
      assertAgentCanReferenceItemFields(ctx, {
        statusId: patch.statusId,
        cycleId: patch.cycleId,
        labelIds: patch.labelIds,
        addLabelIds: patch.addLabelIds,
        removeLabelIds: patch.removeLabelIds,
        blockedByIds: patch.blockedByIds,
      });
      assertSpaceNotArchivedForAgent(ctx, existing.spaceId, options);
      if (nextSpaceId !== existing.spaceId) {
        assertSpaceNotArchivedForAgent(ctx, nextSpaceId, options);
      }
    }

    assertStillVersion(existing, patch.expectedVersion);

    let nextDescription = patch.description ?? existing.description;
    const isTargetedDescriptionEdit = assertValidTargetedEditPatch(
      patch,
      patch.description !== undefined,
      "description",
    );
    if (isTargetedDescriptionEdit) {
      const applied = applyTargetedTextEdit(existing.description, existing.title, patch);
      nextDescription = applied.content;
      if (options.itemEffects) {
        options.itemEffects.textEdit = applied.effect;
      }
    }

    if (nextSpaceId !== null && nextSpaceId !== existing.spaceId && !ctx.getSpace(nextSpaceId)) {
      throw new B4WorkError("NOT_FOUND", `Space not found: ${nextSpaceId}`);
    }

    if (patch.parentId !== undefined && patch.parentId !== null) {
      assertValidParent(ctx, id, patch.parentId);
      const nextParent = getItem(ctx, patch.parentId);
      if (nextParent && nextSpaceId !== nextParent.spaceId) {
        throw crossSpaceSubtaskError(ctx, nextParent.spaceId);
      }
    }

    // Resolve & validate statusId against nextSpaceId
    const spaceChanged = nextSpaceId !== existing.spaceId;
    const prevStatusGroup = existing.statusId ? getStatusGroup(ctx, existing.statusId) : null;
    const wasCanceledFallback =
      existing.meta.canceledStatusFallback === true &&
      existing.archivedAt !== null &&
      existing.completedAt === null;
    const willBeCompleted =
      patch.completedAt !== undefined ? patch.completedAt !== null : existing.completedAt !== null;
    let nextStatusId: string | null;
    let canceledFallback = false;
    let restoredCanceledFromFallback = false;

    const nextParentIdForStatus = patch.parentId !== undefined ? patch.parentId : existing.parentId;
    const nextSpaceForStatus = nextSpaceId ? ctx.getSpace(nextSpaceId) : null;
    const isSubtaskForStatus =
      nextParentIdForStatus !== null && !usesSpaceStatusesForSubtasks(nextSpaceForStatus);
    if (patch.statusId !== undefined) {
      const resolved = resolveStatusForSpace(ctx, nextSpaceId, patch.statusId, existing.statusId);
      nextStatusId = resolved.statusId;
    } else if (spaceChanged) {
      const resolved = resolveStatusForSpace(
        ctx,
        nextSpaceId,
        null,
        existing.statusId,
        wasCanceledFallback,
        willBeCompleted,
        isSubtaskForStatus,
      );
      nextStatusId = resolved.statusId;
      canceledFallback = resolved.canceledFallback;
      restoredCanceledFromFallback = resolved.restoredCanceledFromFallback;
    } else {
      nextStatusId = existing.statusId;
    }

    // Bidirectional sync between completedAt and status.group === "done"
    let nextCompletedAt =
      patch.completedAt !== undefined ? patch.completedAt : existing.completedAt;

    if (patch.statusId !== undefined && patch.completedAt === undefined) {
      const group = nextStatusId ? getStatusGroup(ctx, nextStatusId) : null;
      if (group === "done") {
        nextCompletedAt = existing.completedAt ?? ctx.nowIso();
      } else if (group !== null && existing.completedAt !== null) {
        nextCompletedAt = null;
      }
    } else if (patch.completedAt !== undefined && patch.statusId === undefined && nextSpaceId) {
      const targetGroup: StatusGroup = patch.completedAt !== null ? "done" : "todo";
      const currentGroup = nextStatusId ? getStatusGroup(ctx, nextStatusId) : null;
      if (
        (targetGroup === "done" && currentGroup !== "done") ||
        (targetGroup === "todo" && currentGroup === "done")
      ) {
        const mapped =
          targetGroup === "done"
            ? findStatusInSpaceByGroup(ctx, nextSpaceId, "done")
            : findReopenStatusInSpace(ctx, nextSpaceId);
        if (mapped) {
          nextStatusId = mapped.id;
        }
      }
    } else if (patch.statusId !== undefined && patch.completedAt !== undefined && nextSpaceId) {
      const group = nextStatusId ? getStatusGroup(ctx, nextStatusId) : null;
      if (group === "done" && nextCompletedAt === null) {
        nextCompletedAt = existing.completedAt ?? ctx.nowIso();
      } else if (group === "canceled" && nextCompletedAt !== null) {
        nextCompletedAt = null;
      } else if (
        group !== null &&
        group !== "done" &&
        nextCompletedAt !== null &&
        findStatusInSpaceByGroup(ctx, nextSpaceId, "done") !== null
      ) {
        nextCompletedAt = null;
      }
    }
    if (
      nextStatusId &&
      getStatusGroup(ctx, nextStatusId) === "canceled" &&
      nextCompletedAt !== null
    ) {
      nextCompletedAt = null;
    }

    // Remap custom fields by name+kind when changing Spaces, then apply per-key merge (null deletes key)
    let nextFields = spaceChanged
      ? remapItemFieldsForSpaceMove(ctx, existing.fields, existing.spaceId, nextSpaceId)
      : existing.fields;
    if (patch.fields !== undefined) {
      const validatedPatchFields = validateCustomFieldValues(ctx, nextSpaceId, patch.fields);
      nextFields = { ...nextFields };
      for (const [k, v] of Object.entries(validatedPatchFields)) {
        if (v === null) {
          delete nextFields[k];
        } else {
          nextFields[k] = v;
        }
      }
    }

    const bucketChanged = nextStatusId !== existing.statusId || nextSpaceId !== existing.spaceId;

    // Never silently reopen a canceled item when moved to a Space without a canceled status (or No Space).
    // Archive it cleanly instead, and restore its canceled status if moved back to a Space that has one.
    const autoArchiveCanceled =
      spaceChanged &&
      patch.statusId === undefined &&
      patch.archivedAt === undefined &&
      canceledFallback &&
      existing.completedAt === null &&
      nextCompletedAt === null &&
      existing.archivedAt === null;
    const autoRestoreCanceled =
      spaceChanged &&
      patch.statusId === undefined &&
      patch.archivedAt === undefined &&
      patch.completedAt === undefined &&
      restoredCanceledFromFallback &&
      existing.archivedAt !== null &&
      existing.completedAt === null &&
      nextCompletedAt === null;

    const nextArchivedAt =
      patch.archivedAt !== undefined
        ? patch.archivedAt
        : autoArchiveCanceled
          ? ctx.nowIso()
          : autoRestoreCanceled
            ? null
            : existing.archivedAt;

    let parsedPatchScheduledFor: string | null | undefined;
    let parsedPatchInlineStartTime: string | null = null;
    if (patch.scheduledFor !== undefined) {
      if (patch.scheduledFor === null) {
        parsedPatchScheduledFor = null;
      } else {
        const parsed = parseScheduledForInput(patch.scheduledFor);
        if (!parsed) {
          throw new B4WorkError(
            "VALIDATION",
            `"${patch.scheduledFor}" isn't a valid date. Use YYYY-MM-DD or YYYY-MM-DDTHH:MM, such as 2026-12-30 or 2026-12-30T14:30.`,
          );
        }
        parsedPatchScheduledFor = parsed.dateKey;
        parsedPatchInlineStartTime = parsed.startTime;
      }
    }

    let explicitPatchStartTime: string | null | undefined;
    if (patch.startTime !== undefined) {
      if (patch.startTime === null) {
        explicitPatchStartTime = null;
      } else {
        const normalized = normalizeStartTime(patch.startTime);
        if (!normalized) {
          throw new B4WorkError("VALIDATION", "Use a 24-hour time such as 14:30.");
        }
        explicitPatchStartTime = normalized;
      }
    } else if (parsedPatchInlineStartTime !== null) {
      explicitPatchStartTime = parsedPatchInlineStartTime;
    }

    // Clear waitingOn & waitingNote automatically when completing, archiving, or canceling an item
    // (unless explicitly set in the patch), so closed/archived items never keep stale Needs Me state!
    const nextStatusGroup = nextStatusId ? getStatusGroup(ctx, nextStatusId) : null;
    const transitionedToDone = existing.completedAt === null && nextCompletedAt !== null;
    const transitionedToArchived = existing.archivedAt === null && nextArchivedAt !== null;
    const transitionedToUnarchived = existing.archivedAt !== null && nextArchivedAt === null;
    const transitionedToCanceled =
      nextStatusGroup === "canceled" && prevStatusGroup !== "canceled" && !autoRestoreCanceled;
    const autoClearWaiting = transitionedToDone || transitionedToArchived || transitionedToCanceled;

    const touchesAgentWork =
      patch.waitingOn !== undefined ||
      patch.waitingNote !== undefined ||
      patch.agentRef !== undefined ||
      patch.completedAt !== undefined ||
      transitionedToDone ||
      transitionedToArchived ||
      transitionedToCanceled ||
      metaTouchesAgentWork(existing.meta, patch.meta);
    if (
      touchesAgentWork &&
      options.actor?.type === "agent" &&
      !options.humanApproved &&
      !options.skipAgentOwnershipCheck
    ) {
      const patchAgentRef =
        typeof patch.agentRef === "string" ? patch.agentRef.trim() || null : null;
      assertNotTaken(
        ctx,
        existing,
        {
          agentRef: patchAgentRef,
          actorId: options.actor.id,
          threadId: options.threadId ?? null,
        },
        { allowTakeoverHint: false },
      );
    }
    const { scheduledFor: nextScheduledFor, waitingOn: nextWaitingOn } =
      reconcileScheduleAndWaiting(
        { scheduledFor: existing.scheduledFor, waitingOn: existing.waitingOn },
        {
          ...(parsedPatchScheduledFor !== undefined
            ? { scheduledFor: parsedPatchScheduledFor }
            : {}),
          ...(patch.waitingOn !== undefined
            ? { waitingOn: patch.waitingOn }
            : autoClearWaiting
              ? { waitingOn: null }
              : {}),
        },
      );
    const clearedWaitingOn =
      nextWaitingOn === null &&
      (autoClearWaiting || existing.waitingOn !== null || patch.waitingOn === null);
    const nextWaitingNote =
      patch.waitingNote !== undefined
        ? nextWaitingOn === null && (patch.waitingOn === null || patch.waitingOn === "date")
          ? null
          : patch.waitingNote
        : clearedWaitingOn
          ? null
          : existing.waitingNote;

    const wantedType = patch.type ?? existing.type;
    const nextType: ItemType = wantedType === "intake" ? "task" : wantedType;

    const nextRepeatRule =
      patch.repeatRule !== undefined
        ? validateAndNormalizeRepeatRule(patch.repeatRule)
        : existing.repeatRule;

    const willSpawnNext =
      transitionedToDone &&
      nextRepeatRule !== null &&
      existing.archivedAt === null &&
      nextArchivedAt === null &&
      prevStatusGroup !== "canceled" &&
      nextStatusGroup !== "canceled";

    // Allocate a fresh trailing fractional key whenever moving across status columns or Spaces
    // without an explicit position (or completing a repeating item in place, such as No Space, so
    // its old key is freed for the next occurrence without collisions or key growth).
    const movedCompletedRepeat = willSpawnNext && !bucketChanged;
    const nextPosition =
      patch.position ??
      (bucketChanged || movedCompletedRepeat
        ? nextPositionInBucket(ctx, nextSpaceId, nextStatusId)
        : existing.position);

    // A live repeat ends when an open repeating item transitions to canceled or archived without
    // spawning a next occurrence (completed open items that are not archived already spawn their next round).
    const hadLiveRepeat =
      existing.repeatRule !== null &&
      nextRepeatRule !== null &&
      existing.completedAt === null &&
      existing.archivedAt === null &&
      prevStatusGroup !== "done" &&
      prevStatusGroup !== "canceled";
    const endedThisItemRepeat =
      hadLiveRepeat && !willSpawnNext && (transitionedToCanceled || transitionedToArchived);

    // Strict Space -> List hierarchy: every item always belongs to a Space and a List.
    // Moving across Spaces defaults to the destination Space's first non-inbox list; explicitly
    // setting `spaceId` to the current Space on an Intake item triages it out of the Inbox list
    // into that Space's default non-inbox list; re-parenting inherits the new parent's list.
    const existingListId = existing.listId;
    const inboxListId = readInboxListId(ctx);
    let nextListId: string;
    if (patch.listId !== undefined) {
      nextListId = patch.listId;
    } else if (spaceChanged) {
      const resolved = resolveDefaultListIdForSpace(ctx, nextSpaceId);
      if (!resolved) {
        throw new B4WorkError("VALIDATION", "This Space has no list yet.");
      }
      nextListId = resolved;
    } else if (
      patch.spaceId !== undefined &&
      !cascade.fromParent &&
      inboxListId !== null &&
      existingListId === inboxListId
    ) {
      const nonInboxDefault = resolveDefaultListIdForSpace(ctx, nextSpaceId);
      nextListId = nonInboxDefault ?? existingListId;
    } else {
      nextListId = existingListId;
    }
    if (
      !cascade.fromParent &&
      patch.listId === undefined &&
      patch.parentId !== undefined &&
      patch.parentId !== null &&
      patch.parentId !== existing.parentId
    ) {
      const nextParent = getItem(ctx, patch.parentId);
      if (nextParent && nextParent.spaceId === nextSpaceId && nextParent.listId) {
        nextListId = nextParent.listId;
      }
    }
    if (patch.listId !== undefined && (nextListId !== existingListId || spaceChanged)) {
      const list = ctx.getList(nextListId);
      if (!list) throw new B4WorkError("NOT_FOUND", `List not found: ${nextListId}`);
      if (options.actor?.type === "agent" && !options.humanApproved) {
        ctx.assertAgentsAllowedForAgent(list.spaceId);
      }
      if (list.spaceId !== nextSpaceId) {
        throw new B4WorkError("VALIDATION", "Choose a list from the same Space as this item.");
      }
    }

    // Clear cycleId automatically if item moves to another Space unless explicitly reassigned.
    // Validate cycleId & cycles module whenever cycleId changes to a non-null value OR when spaceId changes
    // (preventing a cross-Space move from smuggling Space A's cycle into Space B!).
    const nextCycleId =
      patch.cycleId !== undefined ? patch.cycleId : spaceChanged ? null : existing.cycleId;
    if (
      patch.cycleId !== undefined &&
      nextCycleId !== null &&
      (nextCycleId !== existing.cycleId || spaceChanged)
    ) {
      ctx.assertModuleEnabled("cycles", nextSpaceId);
      const cyc = ctx.getCycle(nextCycleId);
      if (!cyc) throw new B4WorkError("NOT_FOUND", `Cycle not found: ${nextCycleId}`);
      if (nextSpaceId === null || cyc.spaceId !== nextSpaceId) {
        throw new B4WorkError("VALIDATION", "Choose a cycle from the same Space as this item.");
      }
    }

    // Validate labelIds ONLY when explicitly set (silently dropping any pre-existing stale IDs so
    // restored items with deleted labels are never locked out); when moving across Spaces without
    // explicit labelIds, preserve global labels and remap Space-local labels whose name matches an
    // active label in the destination Space (or globally), dropping only unmatched Space-local ones.
    // Incremental addLabelIds/removeLabelIds are evaluated against the live item's current labels.
    const hasIncrementalLabelOps =
      (patch.addLabelIds && patch.addLabelIds.length > 0) ||
      (patch.removeLabelIds && patch.removeLabelIds.length > 0);
    const spaceMoveRemap =
      patch.labelIds === undefined && spaceChanged
        ? remapLabelsForSpaceMove(ctx, existing.labelIds, nextSpaceId)
        : null;
    let nextLabelIds =
      patch.labelIds !== undefined
        ? validateLabelIdsForUpdate(ctx, patch.labelIds, existing.labelIds, nextSpaceId)
        : spaceMoveRemap !== null
          ? spaceMoveRemap.labelIds
          : hasIncrementalLabelOps
            ? filterValidLabelsForSpaceMove(ctx, existing.labelIds, nextSpaceId)
            : existing.labelIds;
    if (hasIncrementalLabelOps) {
      const removeSet = new Set(patch.removeLabelIds ?? []);
      const validAdded =
        patch.addLabelIds && patch.addLabelIds.length > 0
          ? validateLabelIdsForSpace(ctx, patch.addLabelIds, nextSpaceId)
          : [];
      nextLabelIds = Array.from(
        new Set([...nextLabelIds.filter((lid) => !removeSet.has(lid)), ...validAdded]),
      );
      if (nextLabelIds.length > 20) {
        throw new B4WorkError("VALIDATION", "Items may have at most 20 labels");
      }
    }

    const droppedCycleName =
      spaceChanged &&
      patch.cycleId === undefined &&
      existing.cycleId !== null &&
      nextCycleId === null
        ? (ctx.getCycle(existing.cycleId)?.name ?? null)
        : null;

    const droppedLabelNames = spaceMoveRemap ? spaceMoveRemap.droppedLabelNames : [];

    // Validate blockedByIds ONLY when explicitly set (silently pruning stale deleted/archived IDs
    // already attached to the item so deleting/archiving a blocker never bricks unrelated edits!).
    const nextBlockedByIds =
      patch.blockedByIds !== undefined
        ? validateBlockedByIds(ctx, id, patch.blockedByIds, existing.blockedByIds)
        : existing.blockedByIds;

    const nextDueAt = patch.dueAt !== undefined ? normalizeItemDueAt(patch.dueAt) : existing.dueAt;
    const nextAgentRef = patch.agentRef !== undefined ? patch.agentRef : existing.agentRef;
    const todayKey = ctx.todayDateKey();
    const actorType = options.actor?.type ?? "user";
    const allowAppSchemes = actorType === "user";
    let nextMeta = applyIncrementalLinkOps(
      patch.meta !== undefined
        ? normalizeItemMeta(patch.meta, {
            allowAppSchemes,
            existingLinks: readItemLinks(existing.meta),
          })
        : existing.meta,
      patch,
      { allowAppSchemes },
    );
    if (explicitPatchStartTime !== undefined) {
      if (explicitPatchStartTime === null) {
        const { startTime: _omitStartTime, ...restMeta } = nextMeta;
        nextMeta = restMeta;
      } else {
        nextMeta = { ...nextMeta, startTime: explicitPatchStartTime };
      }
    }
    const hasExplicitWaitingSince =
      patch.meta !== undefined &&
      Object.hasOwn(patch.meta, "waitingSince") &&
      patch.meta.waitingSince !== existing.meta.waitingSince;
    const waitingOnChanged = nextWaitingOn !== existing.waitingOn;
    if (nextWaitingOn === null) {
      if ("waitingSince" in nextMeta) {
        const { waitingSince: _omitWaitingSince, ...restMeta } = nextMeta;
        nextMeta = restMeta;
      }
    } else if (waitingOnChanged && !hasExplicitWaitingSince) {
      nextMeta = { ...nextMeta, waitingSince: ctx.nowIso() };
    }
    const hasExplicitLaterReviewedOn =
      patch.meta !== undefined &&
      Object.hasOwn(patch.meta, "laterReviewedOn") &&
      patch.meta.laterReviewedOn !== existing.meta.laterReviewedOn;
    if (
      "laterReviewedOn" in nextMeta &&
      (nextWaitingOn !== "date" || (existing.waitingOn !== "date" && !hasExplicitLaterReviewedOn))
    ) {
      const { laterReviewedOn: _omitLaterReviewedOn, ...restMeta } = nextMeta;
      nextMeta = restMeta;
    }

    const isOpenAfter =
      nextCompletedAt === null && nextArchivedAt === null && nextStatusGroup !== "canceled";
    const agentRefCleared = nextAgentRef === null && existing.agentRef !== null;
    const userReassignedDifferentAgent =
      actorType === "user" &&
      patch.agentRef !== undefined &&
      patch.agentRef !== existing.agentRef &&
      nextAgentRef !== null &&
      knownAgentName(agentIdFromClient(nextAgentRef)) !== null &&
      itemAgentId(existing) !== agentIdFromClient(nextAgentRef);
    const userTookBackFromAgent =
      actorType === "user" && existing.waitingOn === "agent" && nextWaitingOn === "me";
    const leftAgentScope =
      !isOpenAfter ||
      nextWaitingOn === null ||
      nextWaitingOn === "other" ||
      nextWaitingOn === "date" ||
      agentRefCleared ||
      userReassignedDifferentAgent ||
      userTookBackFromAgent;
    if (leftAgentScope) {
      nextMeta = clearAgentTrackingMeta(nextMeta);
    } else if (
      actorType === "user" &&
      existing.waitingOn === "me" &&
      nextWaitingOn === "agent" &&
      readAgentSilentSince(nextMeta) !== null &&
      readAgentStartedAt(nextMeta) !== null
    ) {
      // User clicked "Leave it" on a silent-returned item: keep agentStartedAt & agentLastSignAt,
      // clear agentSilentSince, and record agentSilentLeftAt so the 24h check won't bounce back.
      nextMeta = {
        ...clearSilentAgentMarkers(nextMeta),
        agentSilentLeftAt: ctx.nowIso(),
      };
    }

    const clearCanceledFallback =
      autoRestoreCanceled ||
      transitionedToUnarchived ||
      patch.statusId !== undefined ||
      patch.completedAt !== undefined ||
      existing.completedAt !== null ||
      nextCompletedAt !== null;

    if (autoArchiveCanceled) {
      nextMeta = { ...nextMeta, canceledStatusFallback: true };
    } else {
      if (clearCanceledFallback && "canceledStatusFallback" in nextMeta) {
        const { canceledStatusFallback: _omitCanceledFallback, ...restMeta } = nextMeta;
        nextMeta = restMeta;
      }
      if (transitionedToUnarchived && "archivedWithParentId" in nextMeta) {
        const { archivedWithParentId: _omitArchivedParent, ...restMeta } = nextMeta;
        nextMeta = restMeta;
      }
    }
    if (
      nextCompletedAt !== existing.completedAt &&
      "undatedCompletion" in nextMeta &&
      !(patch.meta && "undatedCompletion" in patch.meta)
    ) {
      const { undatedCompletion: _omitUndatedCompletion, ...restMeta } = nextMeta;
      nextMeta = restMeta;
    }

    // Only discard a remembered monthly/Feb-29 anchor day when the rule's anchor semantics
    // actually change (clearing Repeat, switching frequency/from, or switching to weekday/last-day),
    // or when the planned date moves off the clamped month-end. Editing interval, breaks, until,
    // or count preserves the remembered anchor day.
    const repeatRuleChanged = !deepEqual(existing.repeatRule, nextRepeatRule);
    const anchorSemanticsChanged =
      nextRepeatRule === null ||
      existing.repeatRule === null ||
      existing.repeatRule.frequency !== nextRepeatRule.frequency ||
      existing.repeatRule.from !== nextRepeatRule.from ||
      nextRepeatRule.from !== "scheduled" ||
      !deepEqual(existing.repeatRule.monthWeekday, nextRepeatRule.monthWeekday) ||
      Boolean(existing.repeatRule.monthLastDay) !== Boolean(nextRepeatRule.monthLastDay) ||
      !deepEqual(existing.repeatRule.weekdays, nextRepeatRule.weekdays);
    const scheduleDateChanged =
      nextScheduledFor !== existing.scheduledFor || nextDueAt !== existing.dueAt;
    if ("recurrenceAnchorDay" in nextMeta && (repeatRuleChanged || scheduleDateChanged)) {
      const nextPlannedDay = nextScheduledFor ?? nextDueAt?.slice(0, 10) ?? null;
      const keepAnchor =
        !anchorSemanticsChanged && nextRepeatRule && nextPlannedDay
          ? rememberedMonthlyAnchorDay(
              nextRepeatRule,
              nextPlannedDay,
              effectiveMonthlyAnchorDay(
                nextRepeatRule,
                nextPlannedDay,
                nextMeta.recurrenceAnchorDay,
              ),
            )
          : undefined;
      if (keepAnchor === undefined) {
        const { recurrenceAnchorDay: _omitAnchorDay, ...restMeta } = nextMeta;
        nextMeta = restMeta;
      }
    }

    // Done means a request arrived: fill in the day, and clear it again if the item is reopened
    const requests = getRequestFields(ctx, { spaceId: nextSpaceId, repeatRule: nextRepeatRule });
    if (requests && transitionedToDone && !isDateKey(nextFields[requests.arrived])) {
      nextFields = { ...nextFields, [requests.arrived]: todayKey };
    } else if (requests && existing.completedAt !== null && nextCompletedAt === null) {
      const { [requests.arrived]: _arrived, ...rest } = nextFields;
      nextFields = rest;
    }

    // Moving a subtask directly to another Space detaches it so no subtask is ever stranded apart from its parent
    let nextParentId = patch.parentId !== undefined ? patch.parentId : existing.parentId;
    let detachedFromParentTitle: string | null = null;
    if (
      !cascade.fromParent &&
      !cascade.skipParentDetach &&
      spaceChanged &&
      existing.parentId !== null &&
      patch.parentId === undefined
    ) {
      const parent = getItemRaw(ctx, existing.parentId);
      if (!parent || parent.deletedAt !== null || parent.spaceId !== nextSpaceId) {
        nextParentId = null;
        if (
          parent &&
          parent.deletedAt === null &&
          (parent.spaceId === null || Boolean(ctx.getSpace(parent.spaceId)))
        ) {
          detachedFromParentTitle = parent.title;
        }
      }
    }

    if (
      nextRepeatRule !== null &&
      nextParentId !== null &&
      (patch.repeatRule !== undefined || patch.parentId !== undefined)
    ) {
      throw new B4WorkError(
        "VALIDATION",
        "Subtasks can't repeat on their own. Put the repeat on the parent item, or clear Repeat first.",
      );
    }

    if (nextCycleId !== existing.cycleId) {
      nextMeta = updateCycleTrackingMeta(nextMeta, existing.cycleId, nextCycleId, todayKey);
    }

    const isCalendarItem = isCalendarSyncedItem({
      meta: nextMeta,
      externalRef: existing.externalRef,
    });
    let nextDaySlot: DaySlot | null =
      patch.daySlot !== undefined
        ? patch.daySlot
        : explicitPatchStartTime !== undefined && explicitPatchStartTime !== null
          ? null
          : existing.daySlot;
    if (nextScheduledFor === null) {
      nextDaySlot = null;
      if ("startTime" in nextMeta) {
        const { startTime: _omitStartTime, ...restMeta } = nextMeta;
        nextMeta = restMeta;
      }
    } else if (
      patch.daySlot !== undefined &&
      explicitPatchStartTime === undefined &&
      !isCalendarItem &&
      "startTime" in nextMeta
    ) {
      const { startTime: _omitStartTime, ...restMeta } = nextMeta;
      nextMeta = restMeta;
    }

    // Keep multi-day span metadata consistent whenever scheduledFor changes without an explicit meta.endDate.
    const hasExplicitEndDate = patch.meta !== undefined && Object.hasOwn(patch.meta, "endDate");
    if (!hasExplicitEndDate && nextScheduledFor !== existing.scheduledFor) {
      if (nextScheduledFor === null) {
        if ("endDate" in nextMeta) {
          const { endDate: _omitEndDate, ...restMeta } = nextMeta;
          nextMeta = restMeta;
        }
      } else if (existing.scheduledFor !== null) {
        const prevEndDate = nextMeta.endDate;
        if (typeof prevEndDate === "string") {
          if (isDateKey(prevEndDate) && prevEndDate >= existing.scheduledFor) {
            const deltaDays = diffDateKeys(existing.scheduledFor, nextScheduledFor);
            nextMeta = { ...nextMeta, endDate: shiftDateKey(prevEndDate, deltaDays) };
          } else {
            const { endDate: _omitEndDate, ...restMeta } = nextMeta;
            nextMeta = restMeta;
          }
        }
      } else if ("endDate" in nextMeta && typeof nextMeta.endDate === "string") {
        const { endDate: _omitEndDate, ...restMeta } = nextMeta;
        nextMeta = restMeta;
      }
    }

    const putOffNow = putsDeadlineOff(patch, nextDueAt, todayKey, options);
    if (putOffNow) {
      nextMeta = { ...nextMeta, putOffOn: todayKey };
    } else if (
      "putOffOn" in nextMeta &&
      (nextDueAt !== existing.dueAt ||
        !isPutOff(
          {
            dueAt: nextDueAt,
            scheduledFor: nextScheduledFor,
            waitingOn: nextWaitingOn,
            meta: nextMeta,
          },
          todayKey,
        ))
    ) {
      const { putOffOn: _omitPutOffOn, ...restMeta } = nextMeta;
      nextMeta = restMeta;
    }

    const nextSiblingPositionValue =
      patch.siblingPosition !== undefined
        ? patch.siblingPosition
        : nextParentId !== existing.parentId
          ? nextParentId !== null
            ? nextSiblingPosition(ctx, nextParentId, id)
            : null
          : (existing.siblingPosition ?? null);

    const candidate: Record<string, unknown> = {
      spaceId: nextSpaceId,
      type: nextType,
      title: patch.title ?? existing.title,
      description: nextDescription,
      statusId: nextStatusId,
      priority: patch.priority ?? existing.priority,
      waitingOn: nextWaitingOn,
      waitingNote: nextWaitingNote,
      agentRef: nextAgentRef,
      repeatRule: nextRepeatRule,
      listId: nextListId,
      cycleId: nextCycleId,
      labelIds: nextLabelIds,
      blockedByIds: nextBlockedByIds,
      scheduledFor: nextScheduledFor,
      dueAt: nextDueAt,
      estimatedMinutes:
        patch.estimatedMinutes !== undefined ? patch.estimatedMinutes : existing.estimatedMinutes,
      daySlot: nextDaySlot,
      parentId: nextParentId,
      position: nextPosition,
      siblingPosition: nextSiblingPositionValue,
      fields: nextFields,
      meta: nextMeta,
      completedAt: nextCompletedAt,
      archivedAt: nextArchivedAt,
    };

    const patchBefore: Record<string, unknown> = {};
    const patchAfter: Record<string, unknown> = {};
    for (const [key, nextVal] of Object.entries(candidate)) {
      const prevVal = (existing as unknown as Record<string, unknown>)[key];
      if (!deepEqual(prevVal, nextVal)) {
        patchBefore[key] = prevVal;
        patchAfter[key] = nextVal;
      }
    }

    // Empty/no-op PATCH writes no event!
    if (Object.keys(patchAfter).length === 0) {
      if (options.actor?.type === "agent") {
        recordAgentItemRead(ctx, id, options.actor.id);
      }
      return existing;
    }

    // When the assigned agent writes a real change to its own open item, update agentLastSignAt
    // (and automatically reclaim the item if it had been silently returned to the user).
    if (actorType === "agent" && options.actor && isOpenAfter) {
      const curMeta = candidate.meta as Record<string, unknown>;
      if (
        readAgentStartedAt(curMeta) !== null &&
        isSameItemAgent({ agentRef: nextAgentRef, meta: curMeta }, options.actor.id)
      ) {
        const now = ctx.nowIso();
        const syncField = (key: "waitingOn" | "waitingNote" | "meta", val: unknown) => {
          candidate[key] = val;
          const prevVal = (existing as unknown as Record<string, unknown>)[key];
          if (!deepEqual(prevVal, val)) {
            patchBefore[key] = prevVal;
            patchAfter[key] = val;
          } else {
            delete patchBefore[key];
            delete patchAfter[key];
          }
        };
        if (isSilentAgentReturn(existing) && patch.waitingOn === undefined && !autoClearWaiting) {
          syncField("waitingOn", "agent");
          syncField("waitingNote", patch.waitingNote !== undefined ? patch.waitingNote : null);
          syncField("meta", {
            ...clearSilentAgentMarkers(curMeta),
            waitingSince: now,
            agentLastSignAt: now,
          });
        } else if (candidate.waitingOn === "agent" || candidate.waitingOn === "me") {
          const { agentSilentLeftAt: _omitLeftAt, ...restCurMeta } = curMeta;
          syncField("meta", { ...restCurMeta, agentLastSignAt: now });
        }
      }
    }

    // Identify subtask cascades BEFORE recording parent event so parent + subtasks share one undoable batchId
    const listChanged = nextListId !== existingListId;
    const needsDescendants =
      !cascade.fromParent &&
      (spaceChanged ||
        listChanged ||
        transitionedToArchived ||
        transitionedToUnarchived ||
        transitionedToCanceled ||
        transitionedToDone);
    const descendants = needsDescendants ? collectDescendantSubtasks(ctx, id) : [];
    const moveSubtasks = spaceChanged
      ? descendants.filter((sub) => sub.spaceId !== nextSpaceId)
      : [];
    const syncListSubtasks =
      !spaceChanged && listChanged
        ? descendants.filter((sub) => (sub.listId ?? null) !== nextListId)
        : [];
    const archiveSubtasks = transitionedToArchived
      ? descendants.filter((sub) => sub.archivedAt === null)
      : [];
    const unarchiveSubtasks = transitionedToUnarchived
      ? descendants.filter(
          (sub) =>
            sub.archivedAt !== null &&
            (sub.meta.archivedWithParentId === id || sub.archivedAt === existing.archivedAt),
        )
      : [];
    const cancelSubtasks = transitionedToCanceled
      ? descendants.filter((sub) => sub.archivedAt === null && isItemOpen(ctx, sub))
      : [];
    const openSubtasksOnComplete = transitionedToDone
      ? descendants.filter((sub) => sub.archivedAt === null && isItemOpen(ctx, sub))
      : [];

    if (options.actor?.type === "agent" && !options.humanApproved) {
      for (const sub of moveSubtasks) {
        ctx.assertAgentsAllowedForAgent(sub.spaceId);
      }
    }

    const willCascadeSubtasks =
      moveSubtasks.length > 0 ||
      syncListSubtasks.length > 0 ||
      archiveSubtasks.length > 0 ||
      unarchiveSubtasks.length > 0 ||
      cancelSubtasks.length > 0;

    // Move same-Space linked doc pages along with the item (pages living in another Space stay put)
    const movePages =
      spaceChanged && isPagesEnabledForScope(ctx, nextSpaceId)
        ? listSameSpaceLinkedDocPages(ctx, id, existing.spaceId)
        : [];
    const willMovePages = movePages.length > 0;

    // Group recurring completion, arrival follow-ups, subtask cascades, linked page moves, and
    // snapshotting an already-auto-completed cycle before a membership/status change under one batchId
    const arrivalCorrected =
      requests !== null &&
      existing.completedAt !== null &&
      nextCompletedAt !== null &&
      isDateKey(nextFields[requests.arrived]) &&
      nextFields[requests.arrived] !== existing.fields[requests.arrived];
    const changesCycleProgress =
      nextCompletedAt !== existing.completedAt ||
      nextStatusId !== existing.statusId ||
      nextArchivedAt !== existing.archivedAt ||
      nextCycleId !== existing.cycleId ||
      nextSpaceId !== existing.spaceId;
    const willFreezeCycle =
      !options.skipAutoFinalizeCycle &&
      changesCycleProgress &&
      existing.cycleId !== null &&
      ctx.isAutoCompletedCycle(existing.cycleId);
    const effectiveOptions: MutationOptions =
      (willSpawnNext ||
        arrivalCorrected ||
        willCascadeSubtasks ||
        willMovePages ||
        willFreezeCycle) &&
      !options.batchId
        ? { ...options, batchId: randomUUID() }
        : options;

    if (willFreezeCycle && existing.cycleId !== null) {
      ctx.freezeAutoCompletedCycleIfNeeded(existing.cycleId, effectiveOptions);
    }

    const updated = applyItemFieldMap(ctx, existing, patchAfter);

    ctx.recordEvent({
      options: effectiveOptions,
      action: "item.updated",
      entityType: "item",
      entityId: id,
      summary:
        effectiveOptions.eventSummary ??
        describeItemUpdateSummary(ctx, {
          existing,
          updated,
          patchAfter,
          prevStatusGroup,
          nextStatusGroup,
          transitionedToArchived,
          transitionedToUnarchived,
          transitionedToCanceled,
          transitionedToDone,
          spaceChanged,
          todayKey,
        }),
      patchBefore,
      patchAfter,
    });

    let movedPagesCount = 0;
    if (movePages.length > 0) {
      const { itemEffects: _omitEffects, ...pageOpts } = effectiveOptions;
      for (const pg of movePages) {
        const prevVersion = pg.version;
        const movedPg = movePageToSpace(ctx, pg, nextSpaceId, pageOpts);
        if (movedPg.version !== prevVersion) movedPagesCount += 1;
      }
    }

    if (options.itemEffects) {
      if (endedThisItemRepeat) {
        recordEndedRepeat(options.itemEffects, id, !cascade.fromParent);
      }
      if (detachedFromParentTitle) {
        options.itemEffects.detachedFromParentTitle = detachedFromParentTitle;
      }
      mergeItemMoveEffects(options.itemEffects, {
        movedPagesCount,
        droppedLabels: droppedLabelNames,
        droppedCycles: droppedCycleName ? [droppedCycleName] : [],
      });
    }

    if (willCascadeSubtasks) {
      const {
        itemEffects: _omitEffects,
        eventSummary: _omitSummary,
        ...childOpts
      } = effectiveOptions;
      const changedSubtaskIds = new Set<string>();

      if (moveSubtasks.length > 0) {
        for (const sub of moveSubtasks) {
          const prevVersion = sub.version;
          const subEffects: ItemUpdateEffects = {
            affectedSubtasks: 0,
            movedPagesCount: 0,
            droppedLabels: [],
            droppedCycleName: null,
            droppedCycles: [],
            archivedBecauseNoCanceledStatus: false,
            openSubtaskIds: [],
          };
          const res = updateItemInternal(
            ctx,
            sub.id,
            {
              spaceId: nextSpaceId,
              ...(nextListId !== null ? { listId: nextListId } : {}),
            },
            { ...childOpts, itemEffects: subEffects },
            { fromParent: true },
          );
          if (res.version !== prevVersion) changedSubtaskIds.add(sub.id);
          if (options.itemEffects) {
            mergeItemMoveEffects(options.itemEffects, subEffects);
          }
        }
      }

      if (syncListSubtasks.length > 0) {
        for (const sub of syncListSubtasks) {
          const curSub = getItem(ctx, sub.id);
          if (!curSub || (curSub.listId ?? null) === nextListId) continue;
          const prevVersion = curSub.version;
          const res = updateItemInternal(ctx, curSub.id, { listId: nextListId }, childOpts, {
            fromParent: true,
          });
          if (res.version !== prevVersion) changedSubtaskIds.add(curSub.id);
        }
      }

      if (archiveSubtasks.length > 0 && nextArchivedAt !== null) {
        for (const sub of archiveSubtasks) {
          const curSub = getItem(ctx, sub.id);
          if (!curSub || curSub.archivedAt !== null) continue;
          const prevVersion = curSub.version;
          const subEffects: ItemUpdateEffects | undefined = options.itemEffects
            ? {
                affectedSubtasks: 0,
                archivedBecauseNoCanceledStatus: false,
                openSubtaskIds: [],
                endedRepeatCount: 0,
                endedRepeatIds: options.itemEffects.endedRepeatIds,
              }
            : undefined;
          const res = updateItemInternal(
            ctx,
            curSub.id,
            {
              archivedAt: nextArchivedAt,
              waitingOn: null,
              waitingNote: null,
              meta: { ...curSub.meta, archivedWithParentId: id },
            },
            subEffects ? { ...childOpts, itemEffects: subEffects } : childOpts,
            { fromParent: true },
          );
          if (res.version !== prevVersion) changedSubtaskIds.add(curSub.id);
          if (options.itemEffects && subEffects) {
            if (options.itemEffects.endedRepeatIds) {
              options.itemEffects.endedRepeatCount = options.itemEffects.endedRepeatIds.size;
            } else if ((subEffects.endedRepeatCount ?? 0) > 0) {
              options.itemEffects.endedRepeatCount =
                (options.itemEffects.endedRepeatCount ?? 0) + (subEffects.endedRepeatCount ?? 0);
            }
          }
        }
      }

      if (unarchiveSubtasks.length > 0) {
        for (const sub of unarchiveSubtasks) {
          const curSub = getItem(ctx, sub.id);
          if (!curSub || curSub.archivedAt === null) continue;
          const prevVersion = curSub.version;
          const { archivedWithParentId: _omitArchivedParent, ...cleanedMeta } = curSub.meta;
          const res = updateItemInternal(
            ctx,
            curSub.id,
            { archivedAt: null, meta: cleanedMeta },
            childOpts,
            { fromParent: true },
          );
          if (res.version !== prevVersion) changedSubtaskIds.add(curSub.id);
        }
      }

      if (cancelSubtasks.length > 0) {
        for (const sub of cancelSubtasks) {
          const curSub = getItem(ctx, sub.id);
          if (!curSub || curSub.archivedAt !== null || !isItemOpen(ctx, curSub)) continue;
          const prevVersion = curSub.version;
          const cancelStatusId =
            curSub.spaceId === nextSpaceId && nextStatusId
              ? nextStatusId
              : curSub.spaceId !== null
                ? (findStatusInSpaceByGroup(ctx, curSub.spaceId, "canceled")?.id ?? null)
                : null;
          const subPatch: UpdateItemInput = cancelStatusId
            ? { statusId: cancelStatusId }
            : {
                archivedAt: ctx.nowIso(),
                waitingOn: null,
                waitingNote: null,
                meta: { ...curSub.meta, canceledStatusFallback: true },
              };
          const subEffects: ItemUpdateEffects | undefined = options.itemEffects
            ? {
                affectedSubtasks: 0,
                archivedBecauseNoCanceledStatus: false,
                openSubtaskIds: [],
                endedRepeatCount: 0,
                endedRepeatIds: options.itemEffects.endedRepeatIds,
              }
            : undefined;
          const res = updateItemInternal(
            ctx,
            curSub.id,
            subPatch,
            subEffects ? { ...childOpts, itemEffects: subEffects } : childOpts,
            { fromParent: true },
          );
          if (res.version !== prevVersion) changedSubtaskIds.add(curSub.id);
          if (options.itemEffects && subEffects) {
            if (options.itemEffects.endedRepeatIds) {
              options.itemEffects.endedRepeatCount = options.itemEffects.endedRepeatIds.size;
            } else if ((subEffects.endedRepeatCount ?? 0) > 0) {
              options.itemEffects.endedRepeatCount =
                (options.itemEffects.endedRepeatCount ?? 0) + (subEffects.endedRepeatCount ?? 0);
            }
          }
        }
      }

      if (options.itemEffects) {
        options.itemEffects.affectedSubtasks += changedSubtaskIds.size;
        if (options.itemEffects.cascadedIds) {
          for (const sid of changedSubtaskIds) options.itemEffects.cascadedIds.add(sid);
        }
      }
    }

    if (options.itemEffects) {
      if (autoArchiveCanceled) {
        options.itemEffects.archivedBecauseNoCanceledStatus = true;
      }
      if (openSubtasksOnComplete.length > 0) {
        for (const sub of openSubtasksOnComplete) {
          options.itemEffects.openSubtaskIds.push(sub.id);
        }
      }
    }

    if (willSpawnNext && nextRepeatRule) {
      const spawned = spawnNextRecurringOccurrence(ctx, updated, effectiveOptions, {
        previousPosition: existing.position,
        previousScheduledFor: existing.scheduledFor,
      });
      if (spawned.nextOccurrence && options.itemEffects) {
        options.itemEffects.nextOccurrence = {
          id: spawned.nextOccurrence.id,
          scheduledFor: spawned.nextOccurrence.scheduledFor,
          dueAt: spawned.nextOccurrence.dueAt,
        };
      } else if (spawned.lastOccurrence && options.itemEffects) {
        options.itemEffects.lastOccurrence = true;
      }
    } else if (arrivalCorrected) {
      const next = getNextOccurrence(ctx, id);
      if (next) followArrival(ctx, updated, next, requests, effectiveOptions);
    }

    if (options.actor?.type === "agent") {
      recordAgentItemRead(ctx, id, options.actor.id);
    }

    if (actorType === "agent" && !cascade.fromParent) {
      const parentForSign = updated.parentId ?? existing.parentId;
      if (parentForSign !== null) {
        recordAgentSign(ctx, parentForSign, effectiveOptions);
      }
    }

    return updated;
  });
}

/** The fields that hold an item's request dates, or null when it repeats in the usual way. */
function getRequestFields(
  ctx: CoreContext,
  item: Pick<Item, "spaceId" | "repeatRule">,
): RequestFields | null {
  if (
    item.repeatRule?.frequency !== "monthly" ||
    item.repeatRule.monthWeekday !== undefined ||
    item.repeatRule.monthLastDay === true ||
    item.spaceId === null
  ) {
    return null;
  }
  const space = ctx.getSpace(item.spaceId);
  if (!space?.settings.requests || !ctx.isModuleEnabled("custom_fields", space.id)) return null;
  return readRequestFields(space.settings, listFieldDefinitions(ctx, space.id));
}

/** The dates of the request after `arrived`: when to ask, and the fields that record the rest. */
function nextRequest(ctx: CoreContext, arrived: Item, fields: RequestFields) {
  const { arrivedOn, target, requestOn } = nextRequestDates(arrived, fields, ctx.todayDateKey());
  return {
    requestOn,
    dueAt: `${requestOn}T23:59:59.000Z`,
    target: fields.target ? { [fields.target]: target } : {},
    lastArrived: fields.lastArrived ? { [fields.lastArrived]: arrivedOn } : {},
  };
}

/** Moves the next request along when the day the last one arrived is corrected. */
function followArrival(
  ctx: CoreContext,
  arrived: Item,
  next: Item,
  fields: RequestFields,
  options: MutationOptions,
): void {
  if (next.completedAt !== null) return;
  const { requestOn, dueAt, target, lastArrived } = nextRequest(ctx, arrived, fields);
  const movedByHand = next.dueAt?.slice(0, 10) !== next.meta.requestOn;
  updateItem(
    ctx,
    next.id,
    movedByHand
      ? { fields: lastArrived }
      : { dueAt, fields: { ...target, ...lastArrived }, meta: { ...next.meta, requestOn } },
    { ...options, allowInternalAgentFields: true },
  );
}

/** The item made when `itemId` was completed, if it has not been deleted. */
function getNextOccurrence(ctx: CoreContext, itemId: string): Item | null {
  const row = ctx.conn.db
    .prepare(
      `SELECT ${ITEM_COLUMNS_SQL}
       FROM items i
       WHERE i.deleted_at IS NULL
         AND json_extract(i.meta_json, '$.spawnedFromItemId') = ?
       LIMIT 1`,
    )
    .get(itemId) as unknown as ItemRow | undefined;
  return row ? mapItemRow(row) : null;
}

/**
 * Only static series/template provenance keys from `completedItem.meta` carry over to the next
 * round. Everything else (links, answers, waitingSince, putOffOn, leftAsItIsOn, T3/GitHub sync
 * markers, agent questions, etc.) belongs to one round only and stays with the completed item.
 */
const CARRIED_RECURRENCE_META_KEYS = ["templateId", "templateName", "startTime"] as const;

function pickCarriedRecurrenceMeta(meta: Record<string, unknown>): Record<string, unknown> {
  const carried: Record<string, unknown> = {};
  for (const key of CARRIED_RECURRENCE_META_KEYS) {
    if (key === "startTime") {
      const startTime = readItemStartTime(meta);
      if (startTime) carried.startTime = startTime;
      continue;
    }
    const val = meta[key];
    if (typeof val === "string" && val.length > 0) {
      carried[key] = val;
    }
  }
  return carried;
}

/**
 * Carries a cycle forward to a spawned occurrence only when the cycle still exists in the same
 * Space, Cycles is enabled there, the cycle has not been finished, and the occurrence date falls
 * within `[startDate, endDate]`.
 */
function resolveCarriedCycleId(
  ctx: CoreContext,
  spaceId: string | null,
  cycleId: string | null,
  targetDateKey: string | null,
): string | null {
  if (!cycleId || !spaceId || !targetDateKey) return null;
  if (!ctx.isModuleEnabled("cycles", spaceId)) return null;
  const cycle = ctx.getCycle(cycleId);
  if (!cycle || cycle.spaceId !== spaceId || cycle.status === "completed") return null;
  if (targetDateKey < cycle.startDate || targetDateKey > cycle.endDate) return null;
  return cycle.id;
}

/**
 * Carries a list forward to a spawned occurrence while it still exists in the same Space
 * and is not archived. Otherwise falls back to the Space's active default list so Space items
 * never lose their list.
 */
function resolveCarriedListId(
  ctx: CoreContext,
  spaceId: string | null,
  listId: string | null | undefined,
): string | null {
  if (!spaceId) return null;
  if (listId) {
    const list = ctx.getList(listId);
    if (list && list.spaceId === spaceId && list.archivedAt === null) {
      return list.id;
    }
  }
  return ctx.getDefaultListForSpace(spaceId)?.id ?? null;
}

/**
 * Collects the full descendant subtask tree to respawn on the next round (parent-first BFS,
 * preserving sibling order). Includes subtasks that were completed and archived, while keeping
 * canceled subtasks, subtasks archived without being done, and soft-deleted subtasks excluded.
 */
function collectRecurringSubtasksToSpawn(ctx: CoreContext, rootParentId: string): Item[] {
  const collected: Item[] = [];
  const queue: string[] = [rootParentId];
  const visited = new Set<string>([rootParentId]);
  const selectChildren = ctx.conn.db.prepare(
    `SELECT ${ITEM_COLUMNS_SQL}
     FROM items i
     LEFT JOIN spaces s ON s.id = i.space_id
     LEFT JOIN statuses st ON st.id = i.status_id
     WHERE i.parent_id = ?
       AND i.deleted_at IS NULL
       AND (i.archived_at IS NULL OR i.completed_at IS NOT NULL)
       AND (i.space_id IS NULL OR s.deleted_at IS NULL)
       AND (st."group" IS NULL OR st."group" != 'canceled')
     ORDER BY (i.sibling_position IS NULL) ASC, i.sibling_position ASC, i.created_at ASC, i.rowid ASC`,
  );

  while (queue.length > 0) {
    const curId = queue.shift();
    if (!curId) break;
    const rows = selectChildren.all(curId) as unknown as ItemRow[];
    for (const row of rows) {
      if (visited.has(row.id)) continue;
      visited.add(row.id);
      collected.push(mapItemRow(row));
      queue.push(row.id);
    }
  }
  return collected;
}

const RECURRENCE_CONFLICT_FIELDS = new Set([
  "deletedAt",
  "archivedAt",
  "completedAt",
  "scheduledFor",
  "repeatRule",
  "meta",
  "spaceId",
]);

type RecurrenceHistoryRow = {
  seq: number;
  action: string;
  batch_id: string | null;
  undoes_seq: number | null;
  patch_after_json: string | null;
};

function findLatestItemDeleteSeq(ctx: CoreContext, itemId: string): number | null {
  const row = ctx.conn.db
    .prepare(
      `SELECT seq FROM event_log
       WHERE entity_type = 'item' AND entity_id = ?
         AND (action = 'item.deleted'
              OR (action = 'event.undone' AND json_extract(patch_after_json, '$.deletedAt') IS NOT NULL))
       ORDER BY seq DESC
       LIMIT 1`,
    )
    .get(itemId) as { seq: number } | undefined;
  return row?.seq ?? null;
}

function patchTouchesRecurrenceConflictField(patchAfterJson: string | null): boolean {
  if (!patchAfterJson) return true;
  try {
    const parsed = JSON.parse(patchAfterJson) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return true;
    return Object.keys(parsed as Record<string, unknown>).some((k) =>
      RECURRENCE_CONFLICT_FIELDS.has(k),
    );
  } catch {
    return true;
  }
}

/**
 * Returns true if `candidateId` was created, restored, or changed in a recurrence-relevant way
 * after `deletedSeq` (ignoring reverted post-delete changes and events in `ignoreBatchId`).
 * When false, `candidateId` already coexisted with the deleted item in this exact state before
 * deletion (e.g., an earlier occurrence reopened while its successor was open, then deleted and
 * immediately undone with ⌘Z), so restoring does not introduce a new duplicate occurrence.
 */
function wasConflictIntroducedAfterDelete(
  ctx: CoreContext,
  candidateId: string,
  candidateSpaceId: string | null,
  deletedSeq: number | null,
  ignoreBatchId?: string | null,
): boolean {
  if (deletedSeq === null) return true;

  const rows = ctx.conn.db
    .prepare(
      `SELECT seq, action, batch_id, undoes_seq, patch_after_json
       FROM event_log
       WHERE entity_type = 'item' AND entity_id = ?
       ORDER BY seq ASC`,
    )
    .all(candidateId) as unknown as RecurrenceHistoryRow[];

  if (rows.length === 0) return false;

  const bySeq = new Map<number, RecurrenceHistoryRow>();
  for (const r of rows) bySeq.set(r.seq, r);

  const undoneSeqs = new Set<number>();
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const r = rows[i] as RecurrenceHistoryRow;
    if (r.action === "event.undone" && r.undoes_seq !== null && !undoneSeqs.has(r.seq)) {
      undoneSeqs.add(r.undoes_seq);
    }
  }

  const rootOriginalSeq = (start: RecurrenceHistoryRow): number => {
    let cur: RecurrenceHistoryRow | undefined = start;
    const seen = new Set<number>();
    while (cur && cur.action === "event.undone" && cur.undoes_seq !== null && !seen.has(cur.seq)) {
      seen.add(cur.seq);
      const target = bySeq.get(cur.undoes_seq);
      if (!target) return cur.undoes_seq;
      cur = target;
    }
    return cur?.seq ?? start.seq;
  };

  for (const r of rows) {
    if (r.seq <= deletedSeq) continue;
    if (undoneSeqs.has(r.seq)) continue;
    if (ignoreBatchId && r.batch_id === ignoreBatchId) continue;

    if (r.action === "event.undone") {
      if (rootOriginalSeq(r) > deletedSeq) continue;
      if (patchTouchesRecurrenceConflictField(r.patch_after_json)) return true;
      continue;
    }

    if (r.action === "item.created" || r.action === "item.restored") {
      return true;
    }

    if (r.action === "item.updated" && patchTouchesRecurrenceConflictField(r.patch_after_json)) {
      return true;
    }
  }

  if (candidateSpaceId !== null) {
    const spaceRows = ctx.conn.db
      .prepare(
        `SELECT seq, action, batch_id, undoes_seq, patch_after_json
         FROM event_log
         WHERE entity_type = 'space' AND entity_id = ?
         ORDER BY seq ASC`,
      )
      .all(candidateSpaceId) as unknown as RecurrenceHistoryRow[];
    if (spaceRows.length > 0) {
      const spaceBySeq = new Map<number, RecurrenceHistoryRow>();
      for (const r of spaceRows) spaceBySeq.set(r.seq, r);
      const spaceUndone = new Set<number>();
      for (let i = spaceRows.length - 1; i >= 0; i -= 1) {
        const r = spaceRows[i] as RecurrenceHistoryRow;
        if (r.action === "event.undone" && r.undoes_seq !== null && !spaceUndone.has(r.seq)) {
          spaceUndone.add(r.undoes_seq);
        }
      }
      const spaceRootSeq = (start: RecurrenceHistoryRow): number => {
        let cur: RecurrenceHistoryRow | undefined = start;
        const seen = new Set<number>();
        while (
          cur &&
          cur.action === "event.undone" &&
          cur.undoes_seq !== null &&
          !seen.has(cur.seq)
        ) {
          seen.add(cur.seq);
          const target = spaceBySeq.get(cur.undoes_seq);
          if (!target) return cur.undoes_seq;
          cur = target;
        }
        return cur?.seq ?? start.seq;
      };
      for (const r of spaceRows) {
        if (r.seq <= deletedSeq) continue;
        if (spaceUndone.has(r.seq)) continue;
        if (ignoreBatchId && r.batch_id === ignoreBatchId) continue;
        if (r.action === "space.restored") return true;
        if (
          r.action === "event.undone" &&
          spaceRootSeq(r) <= deletedSeq &&
          patchTouchesRecurrenceConflictField(r.patch_after_json)
        ) {
          return true;
        }
      }
    }
  }

  return false;
}

/**
 * Checks whether restoring a soft-deleted recurring item would duplicate another active
 * occurrence of the same round (same `spawnedFromItemId`, same `recurrenceSeriesId` +
 * `scheduledFor`, or another active open spawned occurrence in the same series).
 */
export function assertNoRecurringOccurrenceConflict(
  ctx: CoreContext,
  item: Item,
  options?: { deletedSeq?: number | null; ignoreBatchId?: string | null },
): void {
  const spawnedFromItemId =
    typeof item.meta.spawnedFromItemId === "string" && item.meta.spawnedFromItemId.length > 0
      ? item.meta.spawnedFromItemId
      : null;
  const seriesId =
    typeof item.meta.recurrenceSeriesId === "string" && item.meta.recurrenceSeriesId.length > 0
      ? item.meta.recurrenceSeriesId
      : item.repeatRule !== null
        ? item.id
        : null;
  if (!spawnedFromItemId && !seriesId) return;

  const deletedSeq =
    options?.deletedSeq !== undefined ? options.deletedSeq : findLatestItemDeleteSeq(ctx, item.id);
  const ignoreBatchId = options?.ignoreBatchId ?? null;

  type ConflictRow = {
    id: string;
    space_id: string | null;
    scheduled_for: string | null;
    due_at: string | null;
  };
  const pickIntroducedConflict = (rows: readonly ConflictRow[]): ConflictRow | undefined =>
    rows.find((row) =>
      wasConflictIntroducedAfterDelete(ctx, row.id, row.space_id, deletedSeq, ignoreBatchId),
    );

  let conflict: ConflictRow | undefined;

  if (spawnedFromItemId) {
    const rows = ctx.conn.db
      .prepare(
        `SELECT i.id, i.space_id, i.scheduled_for, i.due_at
         FROM items i
         LEFT JOIN spaces s ON s.id = i.space_id
         WHERE i.deleted_at IS NULL
           AND (i.space_id IS NULL OR s.deleted_at IS NULL)
           AND i.id != ?
           AND json_extract(i.meta_json, '$.spawnedFromItemId') = ?`,
      )
      .all(item.id, spawnedFromItemId) as unknown as ConflictRow[];
    conflict = pickIntroducedConflict(rows);
  }

  if (!conflict && seriesId && item.scheduledFor !== null) {
    const rows = ctx.conn.db
      .prepare(
        `SELECT i.id, i.space_id, i.scheduled_for, i.due_at
         FROM items i
         LEFT JOIN spaces s ON s.id = i.space_id
         WHERE i.deleted_at IS NULL
           AND (i.space_id IS NULL OR s.deleted_at IS NULL)
           AND i.id != ?
           AND (json_extract(i.meta_json, '$.recurrenceSeriesId') = ? OR i.id = ?)
           AND i.scheduled_for = ?`,
      )
      .all(item.id, seriesId, seriesId, item.scheduledFor) as unknown as ConflictRow[];
    conflict = pickIntroducedConflict(rows);
  }

  if (!conflict && seriesId && spawnedFromItemId && hasLiveRepeat(ctx, item)) {
    const rows = ctx.conn.db
      .prepare(
        `SELECT i.id, i.space_id, i.scheduled_for, i.due_at
         FROM items i
         LEFT JOIN spaces s ON s.id = i.space_id
         LEFT JOIN statuses st ON st.id = i.status_id
         WHERE i.deleted_at IS NULL
           AND i.archived_at IS NULL
           AND i.completed_at IS NULL
           AND i.repeat_rule_json IS NOT NULL
           AND (st."group" IS NULL OR st."group" NOT IN ('done', 'canceled'))
           AND (i.space_id IS NULL OR s.deleted_at IS NULL)
           AND i.id != ?
           AND json_extract(i.meta_json, '$.recurrenceSeriesId') = ?`,
      )
      .all(item.id, seriesId) as unknown as ConflictRow[];
    conflict = pickIntroducedConflict(rows);
  }

  if (!conflict) return;

  const conflictDate =
    conflict.scheduled_for ??
    item.scheduledFor ??
    conflict.due_at?.slice(0, 10) ??
    item.dueAt?.slice(0, 10);
  throw new B4WorkError(
    "CONFLICT",
    conflictDate
      ? `Cannot restore "${item.title}": there is already an occurrence for ${formatHumanDateKey(conflictDate)}.`
      : `Cannot restore "${item.title}": there is already another occurrence for this round.`,
  );
}

/**
 * Places a newly spawned recurring occurrence at its predecessor's original Space/list key when
 * that key is free in the target `(spaceId, statusId)` bucket, or immediately after it without
 * colliding when another active item already uses that exact key (e.g., completing from another
 * status column).
 */
function resolveSpawnedPosition(
  ctx: CoreContext,
  spaceId: string | null,
  statusId: string | null,
  preferredPosition: string,
): string {
  if (!preferredPosition || preferredPosition.length > 64) {
    return nextPositionInBucket(ctx, spaceId, statusId);
  }
  const collision = ctx.conn.db
    .prepare(
      `SELECT 1 FROM items
       WHERE space_id IS ? AND status_id IS ? AND deleted_at IS NULL AND position = ?
       LIMIT 1`,
    )
    .get(spaceId, statusId, preferredPosition);
  if (!collision) {
    return preferredPosition;
  }
  const nextRow = ctx.conn.db
    .prepare(
      `SELECT position FROM items
       WHERE space_id IS ? AND status_id IS ? AND deleted_at IS NULL AND position > ?
       ORDER BY position ASC
       LIMIT 1`,
    )
    .get(spaceId, statusId, preferredPosition) as { position: string } | undefined;
  try {
    return generateOrderKeyBetween(preferredPosition, nextRow?.position ?? null);
  } catch {
    return nextPositionInBucket(ctx, spaceId, statusId);
  }
}

function spawnNextRecurringOccurrence(
  ctx: CoreContext,
  completedItem: Item,
  options: MutationOptions,
  prior: { previousPosition: string; previousScheduledFor: string | null },
): { nextOccurrence: Item | null; lastOccurrence: boolean } {
  const rule = completedItem.repeatRule;
  if (!rule) return { nextOccurrence: null, lastOccurrence: false };
  const requests = getRequestFields(ctx, completedItem);
  const { itemEffects: _omitEffects, ...restSpawnOpts } = options;
  const spawnOpts: MutationOptions = { ...restSpawnOpts, allowInternalAgentFields: true };

  // Idempotency guard: if this specific item ALREADY spawned an active successor, never duplicate!
  const existingSuccessor = getNextOccurrence(ctx, completedItem.id);
  if (existingSuccessor) {
    if (requests) followArrival(ctx, completedItem, existingSuccessor, requests, spawnOpts);
    return { nextOccurrence: null, lastOccurrence: false };
  }

  const todayKey = ctx.todayDateKey();
  const dueDateKey = completedItem.dueAt ? completedItem.dueAt.slice(0, 10) : null;
  const nextOcc = nextOccurrenceForItem(
    { ...completedItem, repeatRule: rule },
    todayKey,
    "complete",
  );

  if (!requests && nextOcc.dateKey === null) {
    return { nextOccurrence: null, lastOccurrence: Boolean(nextOcc.ended) };
  }

  const hasCount = typeof rule.count === "number" && Number.isInteger(rule.count);
  if (requests && hasCount && (rule.count as number) <= 1) {
    return { nextOccurrence: null, lastOccurrence: true };
  }

  const nextRule: RepeatRule =
    nextOcc.nextCount !== undefined
      ? { ...rule, count: nextOcc.nextCount }
      : requests && hasCount
        ? { ...rule, count: (rule.count as number) - 1 }
        : rule;

  const nextDateKey = nextOcc.dateKey ?? shiftDateKey(todayKey, 1);
  const nextAnchorDay = nextOcc.recurrenceAnchorDay;
  const seriesId =
    typeof completedItem.meta.recurrenceSeriesId === "string"
      ? completedItem.meta.recurrenceSeriesId
      : completedItem.id;

  // Drop parentId if parent was soft-deleted or archived so completing a recurring subtask never fails
  let nextParentId: string | null = completedItem.parentId;
  if (nextParentId !== null) {
    const parent = getItem(ctx, nextParentId);
    if (!parent || parent.archivedAt !== null) {
      nextParentId = null;
    }
  }

  // Keep dueAt aligned with the new occurrence (preserving schedule->due lead time when scheduledFor existed,
  // or aligning directly to nextDateKey when only dueAt existed so due dates never land in the past!).
  let nextDueAt: string | null = null;
  if (completedItem.dueAt && dueDateKey) {
    const leadDays = completedItem.scheduledFor
      ? diffDateKeys(completedItem.scheduledFor, dueDateKey)
      : 0;
    const dueShiftDays = diffDateKeys(dueDateKey, nextDateKey) + leadDays;
    nextDueAt = shiftIsoByDays(completedItem.dueAt, dueShiftDays);
  }

  // Keep only series/template metadata; round-specific links, answers, waiting/sync/review markers stay with the completed round.
  const carriedMeta = pickCarriedRecurrenceMeta(completedItem.meta);

  const nextInput: CreateItemInput = {
    spaceId: completedItem.spaceId,
    type: "task",
    title: completedItem.title,
    description: uncheckChecklistBoxes(completedItem.description),
    priority: completedItem.priority,
    repeatRule: nextRule,
    labelIds: filterValidLabelsForSpaceMove(ctx, completedItem.labelIds, completedItem.spaceId),
    scheduledFor: nextDateKey,
    dueAt: nextDueAt,
    estimatedMinutes: completedItem.estimatedMinutes,
    daySlot: completedItem.daySlot,
    parentId: nextParentId,
    fields: completedItem.fields,
    meta: {
      ...carriedMeta,
      recurrenceSeriesId: seriesId,
      ...(nextAnchorDay !== undefined ? { recurrenceAnchorDay: nextAnchorDay } : {}),
      spawnedFromItemId: completedItem.id,
    },
    source: completedItem.source,
  };

  // A request is dated from the day the last one arrived. It starts without a priority, and in the
  // backlog unless it is time to ask already.
  if (requests && completedItem.spaceId !== null) {
    const next = nextRequest(ctx, completedItem, requests);
    if (rule.until && next.requestOn > rule.until) {
      return { nextOccurrence: null, lastOccurrence: true };
    }
    const { [requests.arrived]: _arrived, ...fields } = completedItem.fields;
    const { recurrenceAnchorDay: _anchorDay, ...meta } = nextInput.meta ?? {};
    if (next.requestOn > todayKey) {
      nextInput.statusId = findStatusInSpaceByGroup(ctx, completedItem.spaceId, "backlog")?.id;
    }
    nextInput.priority = "none";
    nextInput.scheduledFor = null;
    nextInput.dueAt = next.dueAt;
    nextInput.fields = { ...fields, ...next.target, ...next.lastArrived };
    nextInput.meta = { ...meta, requestOn: next.requestOn };
  }

  const targetParentDateKey =
    nextInput.scheduledFor ?? nextInput.dueAt?.slice(0, 10) ?? nextDateKey;
  nextInput.listId = resolveCarriedListId(ctx, completedItem.spaceId, completedItem.listId);
  nextInput.cycleId = resolveCarriedCycleId(
    ctx,
    completedItem.spaceId,
    completedItem.cycleId,
    targetParentDateKey,
  );
  const { statusId: resolvedTargetStatusId } = resolveStatusForSpace(
    ctx,
    nextInput.spaceId ?? null,
    nextInput.statusId ?? null,
    null,
    false,
    false,
    Boolean(nextParentId),
  );
  nextInput.position = resolveSpawnedPosition(
    ctx,
    nextInput.spaceId ?? null,
    resolvedTargetStatusId,
    prior.previousPosition,
  );

  const nextParent = createItemInternal(ctx, nextInput, spawnOpts, {
    preserveExistingRepeatRule: true,
    preserveExistingFields: true,
  });

  // Clone the entire eligible subtask tree (including nested sub-subtasks and done+archived subtasks)
  // in one atomic undoable batch, preserving order, daySlot, relative dates, and internal dependencies.
  const subtasksToSpawn = collectRecurringSubtasksToSpawn(ctx, completedItem.id);
  if (subtasksToSpawn.length > 0) {
    const defaultSubtaskStatusId =
      completedItem.spaceId !== null
        ? (findDefaultSubtaskStatus(ctx, completedItem.spaceId)?.id ?? null)
        : null;

    const lastPosRow = ctx.conn.db
      .prepare(
        `SELECT position FROM items
         WHERE space_id IS ? AND status_id IS ? AND deleted_at IS NULL
         ORDER BY position DESC LIMIT 1`,
      )
      .get(completedItem.spaceId, defaultSubtaskStatusId) as { position: string } | undefined;
    const subtaskPositions = generateOrderKeysBetween(
      lastPosRow?.position ?? null,
      null,
      subtasksToSpawn.length,
    );

    const oldParentBase = completedItem.scheduledFor ?? dueDateKey ?? todayKey;
    const deltaDays = diffDateKeys(oldParentBase, targetParentDateKey);
    const spawnedOldIdSet = new Set(subtasksToSpawn.map((s) => s.id));
    const oldToNewId = new Map<string, string>();
    const deferredBlockers: Array<{ newSubId: string; oldBlockerIds: string[] }> = [];

    for (let idx = 0; idx < subtasksToSpawn.length; idx += 1) {
      const sub = subtasksToSpawn[idx] as Item;
      const newParentId =
        sub.parentId === completedItem.id
          ? nextParent.id
          : (oldToNewId.get(sub.parentId ?? "") ?? nextParent.id);

      const nextSubScheduledFor =
        sub.scheduledFor !== null ? shiftDateKey(sub.scheduledFor, deltaDays) : null;
      const nextSubDueAt = sub.dueAt !== null ? shiftIsoByDays(sub.dueAt, deltaDays) : null;
      const nextSubListId = resolveCarriedListId(
        ctx,
        completedItem.spaceId,
        sub.listId ?? completedItem.listId,
      );
      const nextSubCycleId = resolveCarriedCycleId(
        ctx,
        completedItem.spaceId,
        sub.cycleId,
        nextSubScheduledFor ?? nextSubDueAt?.slice(0, 10) ?? targetParentDateKey,
      );

      const internalOldBlockers: string[] = [];
      const seenBlocker = new Set<string>();
      for (const bid of sub.blockedByIds) {
        if (bid === sub.id || !spawnedOldIdSet.has(bid) || seenBlocker.has(bid)) continue;
        seenBlocker.add(bid);
        internalOldBlockers.push(bid);
        if (internalOldBlockers.length >= 20) break;
      }

      const canWireInline =
        internalOldBlockers.length > 0 && internalOldBlockers.every((bid) => oldToNewId.has(bid));
      const inlineBlockedByIds = canWireInline
        ? internalOldBlockers.map((bid) => oldToNewId.get(bid) as string)
        : [];

      const subStartTime = readItemStartTime(sub.meta);
      const createdSub = createItemInternal(
        ctx,
        {
          spaceId: completedItem.spaceId,
          type: "task",
          title: sub.title,
          description: uncheckChecklistBoxes(sub.description),
          priority: sub.priority,
          statusId: defaultSubtaskStatusId,
          listId: nextSubListId,
          cycleId: nextSubCycleId,
          labelIds: filterValidLabelsForSpaceMove(ctx, sub.labelIds, completedItem.spaceId),
          blockedByIds: inlineBlockedByIds,
          scheduledFor: nextSubScheduledFor,
          ...(subStartTime ? { startTime: subStartTime } : {}),
          dueAt: nextSubDueAt,
          estimatedMinutes: sub.estimatedMinutes,
          daySlot: sub.daySlot,
          parentId: newParentId,
          position: subtaskPositions[idx],
          fields: { ...sub.fields },
          source: sub.source === "sense" || completedItem.source === "sense" ? "sense" : sub.source,
        },
        spawnOpts,
        { preserveExistingFields: true },
      );

      oldToNewId.set(sub.id, createdSub.id);
      if (internalOldBlockers.length > 0 && !canWireInline) {
        deferredBlockers.push({ newSubId: createdSub.id, oldBlockerIds: internalOldBlockers });
      }
    }

    for (const { newSubId, oldBlockerIds } of deferredBlockers) {
      const remapped = oldBlockerIds
        .map((bid) => oldToNewId.get(bid))
        .filter((mappedId): mappedId is string => Boolean(mappedId));
      if (remapped.length > 0) {
        updateItemInternal(ctx, newSubId, { blockedByIds: remapped }, spawnOpts, {
          fromParent: true,
        });
      }
    }
  }

  carryRecurringTodayOrder(ctx, completedItem, nextParent, spawnOpts, prior.previousScheduledFor);

  return { nextOccurrence: nextParent, lastOccurrence: false };
}

/** The item and its repeat rule, if its current occurrence can be skipped. Throws if not. */
export function getSkippableItem(
  ctx: CoreContext,
  id: string,
): { existing: Item; rule: RepeatRule } {
  const existing = getItem(ctx, id);
  if (!existing) {
    throw new B4WorkError("NOT_FOUND", `Item not found: ${id}`);
  }
  const rule = existing.repeatRule;
  if (!rule) {
    throw new B4WorkError("VALIDATION", "Only repeating items can skip a time.");
  }
  const statusGroup = existing.statusId ? getStatusGroup(ctx, existing.statusId) : null;
  if (
    existing.completedAt !== null ||
    existing.archivedAt !== null ||
    statusGroup === "done" ||
    statusGroup === "canceled"
  ) {
    throw new B4WorkError(
      "VALIDATION",
      existing.completedAt !== null || statusGroup === "done"
        ? "Cannot skip an occurrence on a completed item."
        : existing.archivedAt !== null
          ? "Cannot skip an occurrence on an archived item. Restore it first."
          : "Cannot skip an occurrence on a canceled item. Reopen it first.",
    );
  }
  if (getRequestFields(ctx, existing)) {
    throw new B4WorkError(
      "VALIDATION",
      "The next request is dated from the day this one arrives, so it cannot be skipped. Change its due date instead.",
    );
  }
  return { existing, rule };
}

/**
 * Advances a recurring item to its next occurrence in-place without marking it complete
 * (keeps completion metrics honest, preserves dueAt lead time, shifts dated open subtasks in the
 * same undoable batch, and stays 100% Undo/Redoable).
 */
export function skipRecurringOccurrence(
  ctx: CoreContext,
  id: string,
  params: { expectedVersion?: number } = {},
  options: MutationOptions = {},
): Item {
  return ctx.conn.transaction(() => {
    const { existing, rule } = getSkippableItem(ctx, id);
    if (options.actor?.type === "agent" && !options.humanApproved) {
      ctx.assertAgentsAllowedForAgent(existing.spaceId);
    }
    const todayKey = ctx.todayDateKey();
    const dueDateKey = existing.dueAt ? existing.dueAt.slice(0, 10) : null;
    const { dateKey: nextDateKey, recurrenceAnchorDay: nextAnchorDay } = nextOccurrenceForItem(
      { ...existing, repeatRule: rule },
      todayKey,
      "skip",
    );
    if (nextDateKey === null) {
      throw new B4WorkError(
        "VALIDATION",
        "This is the last occurrence — there is no later date before the repeat ends.",
      );
    }

    let nextDueAt: string | undefined;
    if (existing.dueAt && dueDateKey) {
      const leadDays = existing.scheduledFor ? diffDateKeys(existing.scheduledFor, dueDateKey) : 0;
      const dueShiftDays = diffDateKeys(dueDateKey, nextDateKey) + leadDays;
      nextDueAt = shiftIsoByDays(existing.dueAt, dueShiftDays);
    }

    const oldParentBase = existing.scheduledFor ?? dueDateKey ?? todayKey;
    const deltaDays = diffDateKeys(oldParentBase, nextDateKey);
    const nextParentCycleId = resolveCarriedCycleId(
      ctx,
      existing.spaceId,
      existing.cycleId,
      nextDateKey,
    );
    const subtasksToUpdate =
      deltaDays !== 0
        ? collectDescendantSubtasks(ctx, id).flatMap((sub) => {
            if (sub.archivedAt !== null || !isItemOpen(ctx, sub)) return [];
            const nextSubScheduledFor =
              sub.scheduledFor !== null ? shiftDateKey(sub.scheduledFor, deltaDays) : null;
            const nextSubDueAt = sub.dueAt !== null ? shiftIsoByDays(sub.dueAt, deltaDays) : null;
            const nextSubCycleId =
              sub.cycleId !== null
                ? resolveCarriedCycleId(
                    ctx,
                    sub.spaceId,
                    sub.cycleId,
                    nextSubScheduledFor ?? nextSubDueAt?.slice(0, 10) ?? nextDateKey,
                  )
                : null;
            const cycleChanged = sub.cycleId !== null && nextSubCycleId !== sub.cycleId;
            if (sub.scheduledFor === null && sub.dueAt === null && !cycleChanged) return [];
            return [
              {
                sub,
                patch: {
                  ...(nextSubScheduledFor !== null ? { scheduledFor: nextSubScheduledFor } : {}),
                  ...(nextSubDueAt !== null ? { dueAt: nextSubDueAt } : {}),
                  ...(cycleChanged ? { cycleId: nextSubCycleId } : {}),
                } satisfies UpdateItemInput,
              },
            ];
          })
        : [];
    const willCarryTodayOrder = hasRecurringTodayOrderToCarry(
      ctx,
      existing,
      nextDateKey,
      existing.scheduledFor,
    );
    const effectiveOpts: MutationOptions =
      (subtasksToUpdate.length > 0 || willCarryTodayOrder) && !options.batchId
        ? { ...options, batchId: randomUUID() }
        : options;

    const { recurrenceAnchorDay: _omitAnchorDay, ...restMeta } = existing.meta;
    const nextMeta =
      nextAnchorDay !== undefined ? { ...restMeta, recurrenceAnchorDay: nextAnchorDay } : restMeta;

    const updatedParent = updateItem(
      ctx,
      id,
      {
        scheduledFor: nextDateKey,
        ...(nextDueAt !== undefined ? { dueAt: nextDueAt } : {}),
        ...(nextParentCycleId !== existing.cycleId ? { cycleId: nextParentCycleId } : {}),
        meta: nextMeta,
        expectedVersion: params.expectedVersion,
      },
      { ...effectiveOpts, allowInternalAgentFields: true },
    );

    const { itemEffects: _omitEffects, ...followUpOpts } = effectiveOpts;
    if (subtasksToUpdate.length > 0) {
      for (const { sub, patch } of subtasksToUpdate) {
        updateItemInternal(ctx, sub.id, patch, followUpOpts, { fromParent: true });
      }
    }

    carryRecurringTodayOrder(ctx, existing, updatedParent, followUpOpts, existing.scheduledFor);

    return updatedParent;
  });
}

export function reorderItems(
  ctx: CoreContext,
  input: ReorderItemsInput,
  options: MutationOptions = {},
): Item[] {
  const batchId = options.batchId ?? randomUUID();
  return ctx.conn.transaction(() => {
    const updatedItems: Item[] = [];
    const parentEffects = options.itemEffects;
    const endedRepeatIds = parentEffects?.endedRepeatIds ?? new Set<string>();
    const cascadedIds = parentEffects?.cascadedIds ?? new Set<string>();
    const openSubtaskIdSet = new Set<string>(parentEffects?.openSubtaskIds ?? []);
    if (parentEffects) {
      parentEffects.endedRepeatIds = endedRepeatIds;
      parentEffects.cascadedIds = cascadedIds;
    }
    for (const move of input.moves) {
      const moveEffects: ItemUpdateEffects | undefined = parentEffects
        ? {
            affectedSubtasks: 0,
            archivedBecauseNoCanceledStatus: false,
            openSubtaskIds: [],
            endedRepeatIds,
            cascadedIds,
          }
        : undefined;
      const updated = updateItem(
        ctx,
        move.id,
        {
          ...(move.parentId !== undefined ? { parentId: move.parentId } : {}),
          ...(move.statusId !== undefined ? { statusId: move.statusId } : {}),
          ...(move.position !== undefined ? { position: move.position } : {}),
          ...(move.siblingPosition !== undefined ? { siblingPosition: move.siblingPosition } : {}),
        },
        moveEffects ? { ...options, batchId, itemEffects: moveEffects } : { ...options, batchId },
      );
      if (parentEffects && moveEffects) {
        parentEffects.affectedSubtasks += moveEffects.affectedSubtasks;
        if (moveEffects.endedRepeat) parentEffects.endedRepeat = true;
        if (moveEffects.lastOccurrence) parentEffects.lastOccurrence = true;
        parentEffects.endedRepeatCount = endedRepeatIds.size;
        for (const sid of moveEffects.openSubtaskIds) openSubtaskIdSet.add(sid);
      }
      updatedItems.push(updated);
    }
    if (parentEffects) {
      parentEffects.openSubtaskIds = Array.from(openSubtaskIdSet);
    }
    return updatedItems;
  });
}

export function deleteItem(
  ctx: CoreContext,
  id: string,
  options: MutationOptions = {},
): { deleted: true; deletedCount: number; batchId: string } {
  return ctx.conn.transaction(() => {
    const existing = getItem(ctx, id);
    if (!existing) throw new B4WorkError("NOT_FOUND", `Item not found: ${id}`);
    if (options.actor?.type === "agent" && !options.humanApproved) {
      ctx.assertAgentsAllowedForAgent(existing.spaceId);
    }

    // Collect active descendant subtasks so deleting a parent never strands orphan children!
    const descendants: Item[] = [];
    const queue: string[] = [id];
    const visited = new Set<string>([id]);
    while (queue.length > 0) {
      const curId = queue.shift();
      if (!curId) break;
      const childRows = ctx.conn.db
        .prepare(
          `SELECT ${ITEM_COLUMNS_SQL} FROM items i WHERE i.parent_id = ? AND i.deleted_at IS NULL`,
        )
        .all(curId) as unknown as ItemRow[];
      for (const r of childRows) {
        if (visited.has(r.id)) continue;
        visited.add(r.id);
        descendants.push(mapItemRow(r));
        queue.push(r.id);
      }
    }

    const affectedCycleIds = new Set<string>();
    if (!options.skipAutoFinalizeCycle) {
      for (const target of [existing, ...descendants]) {
        if (target.cycleId !== null) {
          affectedCycleIds.add(target.cycleId);
        }
      }
    }
    const freezeCycleIds = Array.from(affectedCycleIds).filter((cid) =>
      ctx.isAutoCompletedCycle(cid),
    );

    const allItemIds = [existing.id, ...descendants.map((d) => d.id)];
    const linkedActiveFocus = findActiveFocusSessionsForItems(ctx, allItemIds);
    const deletedAt = ctx.nowIso();
    const batchId =
      descendants.length > 0 || freezeCycleIds.length > 0 || linkedActiveFocus.length > 0
        ? (options.batchId ?? randomUUID())
        : (options.batchId ?? null);
    const effectiveOpts: MutationOptions = batchId ? { ...options, batchId } : options;

    for (const cid of freezeCycleIds) {
      ctx.freezeAutoCompletedCycleIfNeeded(cid, effectiveOpts);
    }

    // Unlink any active focus timer first so Undo Batch restores the item(s) before relinking
    if (linkedActiveFocus.length > 0) {
      unlinkActiveFocusSessionsForItems(ctx, allItemIds, effectiveOpts, linkedActiveFocus);
    }

    // Soft-delete children first, then parent, so Undo Batch restores parent first then children cleanly
    for (const child of descendants.reverse()) {
      applyItemFieldMap(ctx, child, { deletedAt });
      ctx.recordEvent({
        options: effectiveOpts,
        action: "item.deleted",
        entityType: "item",
        entityId: child.id,
        summary: `Deleted subtask "${child.title}"`,
        patchBefore: { deletedAt: null },
        patchAfter: { deletedAt },
      });
    }

    applyItemFieldMap(ctx, existing, { deletedAt });
    ctx.recordEvent({
      options: effectiveOpts,
      action: "item.deleted",
      entityType: "item",
      entityId: id,
      summary:
        descendants.length > 0
          ? `Deleted "${existing.title}" (+${countOf(descendants.length, "subtask")})`
          : `Deleted "${existing.title}"`,
      patchBefore: { deletedAt: null },
      patchAfter: { deletedAt },
    });

    if (options.actor?.type === "agent" && existing.parentId !== null) {
      recordAgentSign(ctx, existing.parentId, effectiveOpts);
    }

    return {
      deleted: true,
      deletedCount: 1 + descendants.length,
      batchId: batchId ?? "",
    };
  });
}

export function bulkUpdateItems(
  ctx: CoreContext,
  input: BulkUpdateItemsInput,
  options: MutationOptions = {},
): BulkUpdateItemsResult {
  const uniqueIds = Array.from(new Set(input.ids));
  return ctx.conn.transaction(() => {
    assertAgentItemUpdateFields(input.patch, options);
    if (options.actor?.type === "agent" && !options.humanApproved) {
      if (input.spaceId !== undefined) ctx.assertAgentsAllowedForAgent(input.spaceId);
      if (input.patch.spaceId !== undefined) ctx.assertAgentsAllowedForAgent(input.patch.spaceId);
      assertAgentCanReferenceItemFields(ctx, {
        statusId: input.patch.statusId,
        cycleId: input.patch.cycleId,
        addLabelIds: input.patch.addLabelIds,
        removeLabelIds: input.patch.removeLabelIds,
      });
      if (input.spaceId !== undefined) assertSpaceNotArchivedForAgent(ctx, input.spaceId, options);
      if (input.patch.spaceId !== undefined) {
        assertSpaceNotArchivedForAgent(ctx, input.patch.spaceId, options);
      }
    }
    if (
      input.patch.spaceId !== undefined &&
      input.patch.spaceId !== null &&
      !ctx.getSpace(input.patch.spaceId)
    ) {
      throw new B4WorkError("NOT_FOUND", `Space not found: ${input.patch.spaceId}`);
    }

    const targets: Item[] = [];
    for (const id of uniqueIds) {
      const existing = getItem(ctx, id);
      if (!existing) {
        throw new B4WorkError("NOT_FOUND", `Item not found: ${id}`);
      }
      if (options.actor?.type === "agent" && !options.humanApproved) {
        ctx.assertAgentsAllowedForAgent(existing.spaceId);
      }
      if (input.spaceId !== undefined && existing.spaceId !== input.spaceId) {
        throw new B4WorkError(
          "VALIDATION",
          `Item "${existing.title}" does not belong to Space "${input.spaceId ?? "none"}"`,
        );
      }
      if (input.patch.cycleId !== undefined && input.patch.cycleId !== null) {
        const destSpaceId =
          input.patch.spaceId !== undefined ? input.patch.spaceId : existing.spaceId;
        ctx.assertModuleEnabled("cycles", destSpaceId);
      }
      targets.push(existing);
    }

    const { addLabelIds, removeLabelIds, ...basePatch } = input.patch;
    const hasLabelOps =
      (addLabelIds && addLabelIds.length > 0) || (removeLabelIds && removeLabelIds.length > 0);
    const removeSet = new Set(removeLabelIds ?? []);

    const targetIdSet = new Set(targets.map((t) => t.id));
    const targetById = new Map(targets.map((t) => [t.id, t]));
    const ancestorDepthInSelection = (item: Item): number => {
      let depth = 0;
      const seen = new Set<string>([item.id]);
      let curParentId = item.parentId;
      while (curParentId && !seen.has(curParentId)) {
        seen.add(curParentId);
        const parent = targetById.get(curParentId) ?? getItem(ctx, curParentId);
        if (!parent) break;
        if (targetIdSet.has(parent.id)) depth += 1;
        curParentId = parent.parentId;
      }
      return depth;
    };
    // Process ancestors BEFORE descendants so moving/archiving/canceling a parent+child selection
    // keeps parent-child relationships intact and avoids duplicate work.
    const orderedTargets = [...targets].sort(
      (a, b) => ancestorDepthInSelection(a) - ancestorDepthInSelection(b),
    );
    const initialVersionById = new Map(targets.map((t) => [t.id, t.version]));

    const batchId = options.batchId ?? randomUUID();
    const cascadedIds = new Set<string>();
    const endedRepeatIds = new Set<string>();
    const openSubtaskIdSet = new Set<string>();
    const droppedLabels: string[] = [];
    const droppedCycles: string[] = [];
    const detachedParents: string[] = [];
    let movedPagesCount = 0;
    let archivedCanceledCount = 0;

    for (const initialTarget of orderedTargets) {
      const current = getItem(ctx, initialTarget.id);
      if (!current) continue;
      const destSpaceId = basePatch.spaceId !== undefined ? basePatch.spaceId : current.spaceId;
      let itemPatch: UpdateItemInput = basePatch;
      let bulkRemapDropped: string[] = [];
      if (hasLabelOps) {
        // Always prune any pre-existing stale/out-of-scope label IDs before applying bulk add/remove
        // so one stale ID never aborts bulk labeling across the entire selection!
        const bulkSpaceChanged =
          basePatch.spaceId !== undefined && basePatch.spaceId !== current.spaceId;
        const remapped = bulkSpaceChanged
          ? remapLabelsForSpaceMove(ctx, current.labelIds, destSpaceId)
          : null;
        if (remapped) bulkRemapDropped = remapped.droppedLabelNames;
        const baseLabels = remapped
          ? remapped.labelIds
          : filterValidLabelsForSpaceMove(ctx, current.labelIds, destSpaceId);
        const validAdded =
          addLabelIds && addLabelIds.length > 0
            ? validateLabelIdsForSpace(ctx, addLabelIds, destSpaceId)
            : [];
        const nextLabels = Array.from(
          new Set([...baseLabels.filter((lid) => !removeSet.has(lid)), ...validAdded]),
        );
        if (nextLabels.length > 20) {
          throw new B4WorkError("VALIDATION", "Items may have at most 20 labels");
        }
        itemPatch = { ...basePatch, labelIds: nextLabels };
      }
      const perItemEffects: ItemUpdateEffects = {
        affectedSubtasks: 0,
        movedPagesCount: 0,
        droppedLabels: [...bulkRemapDropped],
        droppedCycleName: null,
        droppedCycles: [],
        detachedFromParentTitle: null,
        archivedBecauseNoCanceledStatus: false,
        endedRepeatCount: 0,
        endedRepeatIds,
        openSubtaskIds: [],
        cascadedIds,
      };
      updateItemInternal(
        ctx,
        current.id,
        itemPatch,
        { ...options, batchId, itemEffects: perItemEffects },
        { skipParentDetach: ancestorDepthInSelection(initialTarget) > 0 },
      );
      movedPagesCount += perItemEffects.movedPagesCount ?? 0;
      for (const label of perItemEffects.droppedLabels ?? []) {
        if (!droppedLabels.includes(label)) droppedLabels.push(label);
      }
      for (const cycle of perItemEffects.droppedCycles ?? []) {
        if (!droppedCycles.includes(cycle)) droppedCycles.push(cycle);
      }
      if (
        perItemEffects.detachedFromParentTitle &&
        !detachedParents.includes(perItemEffects.detachedFromParentTitle)
      ) {
        detachedParents.push(perItemEffects.detachedFromParentTitle);
      }
      if (perItemEffects.archivedBecauseNoCanceledStatus) {
        archivedCanceledCount += 1;
      }
      for (const sid of perItemEffects.openSubtaskIds) {
        if (!targetIdSet.has(sid)) openSubtaskIdSet.add(sid);
      }
    }

    let updatedCount = 0;
    for (const target of orderedTargets) {
      const after = getItem(ctx, target.id);
      if (after && after.version !== initialVersionById.get(target.id)) {
        updatedCount += 1;
      }
    }
    const extraCascadedSubtasks = Array.from(cascadedIds).filter(
      (sid) => !targetIdSet.has(sid),
    ).length;
    const endedRepeatCount = endedRepeatIds.size;
    const openSubtaskIds = Array.from(openSubtaskIdSet);

    return {
      batchId: updatedCount > 0 || extraCascadedSubtasks > 0 ? batchId : "",
      updatedCount,
      ...(extraCascadedSubtasks > 0 ? { affectedSubtasks: extraCascadedSubtasks } : {}),
      ...(movedPagesCount > 0 ? { movedPagesCount } : {}),
      ...(droppedLabels.length > 0 ? { droppedLabels } : {}),
      ...(droppedCycles.length > 0 ? { droppedCycles } : {}),
      ...(detachedParents.length > 0 ? { detachedParents } : {}),
      ...(archivedCanceledCount > 0 ? { archivedCanceledCount } : {}),
      ...(endedRepeatCount > 0 ? { endedRepeatCount } : {}),
      ...(openSubtaskIds.length > 0 ? { openSubtaskIds } : {}),
    };
  });
}

function assertDoneStatusInSpace(ctx: CoreContext, spaceId: string, statusId: string): Status {
  const space = ctx.getSpace(spaceId);
  if (!space) {
    throw new B4WorkError("NOT_FOUND", `Space not found: ${spaceId}`);
  }
  const row = ctx.conn.db
    .prepare("SELECT * FROM statuses WHERE id = ? AND space_id = ?")
    .get(statusId, spaceId) as unknown as StatusRow | undefined;
  if (!row) {
    throw new B4WorkError("NOT_FOUND", `Status not found in this Space: ${statusId}`);
  }
  const status = mapStatusRow(row);
  if (status.group !== "done") {
    throw new B4WorkError("VALIDATION", `“${status.name}” isn't a finished status.`);
  }
  return status;
}

function archiveDoneCutoffs(dateKey: string) {
  return {
    week: shiftDateKey(dateKey, -7),
    month: shiftDateKeyMonths(dateKey, -1),
    three_months: shiftDateKeyMonths(dateKey, -3),
  };
}

export function previewArchiveDoneItems(
  ctx: CoreContext,
  input: { spaceId: string; statusId: string; listId?: string; dateKey?: string },
): ArchiveDoneItemsPreview {
  const status = assertDoneStatusInSpace(ctx, input.spaceId, input.statusId);
  let scopedListId: string | null = null;
  if (input.listId) {
    const list = ctx.getList(input.listId);
    if (!list || list.spaceId !== input.spaceId) {
      throw new B4WorkError("NOT_FOUND", `List not found in Space: ${input.listId}`);
    }
    scopedListId = list.id;
  }
  const dateKey = input.dateKey ?? ctx.todayDateKey();
  const cutoffs = archiveDoneCutoffs(dateKey);
  const listClause = scopedListId ? "AND i.list_id = ?" : "";
  const queryParams: string[] = [
    startOfDay(cutoffs.week),
    startOfDay(cutoffs.month),
    startOfDay(cutoffs.three_months),
    input.spaceId,
    input.statusId,
    ...(scopedListId ? [scopedListId] : []),
  ];
  const row = ctx.conn.db
    .prepare(
      `SELECT
         COUNT(*) AS allCount,
         COALESCE(SUM(CASE WHEN i.completed_at IS NOT NULL AND i.completed_at < ? THEN 1 ELSE 0 END), 0) AS weekCount,
         COALESCE(SUM(CASE WHEN i.completed_at IS NOT NULL AND i.completed_at < ? THEN 1 ELSE 0 END), 0) AS monthCount,
         COALESCE(SUM(CASE WHEN i.completed_at IS NOT NULL AND i.completed_at < ? THEN 1 ELSE 0 END), 0) AS threeMonthsCount
       FROM items i
       LEFT JOIN items parent ON parent.id = i.parent_id
       WHERE i.deleted_at IS NULL
         AND i.archived_at IS NULL
         AND i.space_id = ?
         AND i.status_id = ?
         ${listClause}
         AND ${IS_TOP_LEVEL_SQL}`,
    )
    .get(...queryParams) as {
    allCount: number;
    weekCount: number;
    monthCount: number;
    threeMonthsCount: number;
  };
  const mirrorDir = readAppState<unknown>(ctx, "vault_mirror_dir");
  return {
    spaceId: input.spaceId,
    statusId: status.id,
    statusName: status.name,
    ...(scopedListId ? { listId: scopedListId } : {}),
    dateKey,
    counts: {
      week: row.weekCount,
      month: row.monthCount,
      three_months: row.threeMonthsCount,
      all: row.allCount,
    },
    cutoffs,
    hasMarkdownFolder: typeof mirrorDir === "string" && mirrorDir.trim().length > 0,
  };
}

export function archiveDoneItems(
  ctx: CoreContext,
  input: ArchiveDoneItemsInput,
  options: MutationOptions = {},
): ArchiveDoneItemsResult {
  if (options.actor?.type === "agent" && !options.humanApproved) {
    throw new B4WorkError("FORBIDDEN", "Only a human user can archive finished items in bulk.");
  }
  return ctx.conn.transaction(() => {
    assertDoneStatusInSpace(ctx, input.spaceId, input.statusId);
    let scopedListId: string | null = null;
    if (input.listId) {
      const list = ctx.getList(input.listId);
      if (!list || list.spaceId !== input.spaceId) {
        throw new B4WorkError("NOT_FOUND", `List not found in Space: ${input.listId}`);
      }
      scopedListId = list.id;
    }
    const dateKey = input.dateKey ?? ctx.todayDateKey();
    const cutoffs = archiveDoneCutoffs(dateKey);
    const cutoffDateKey = input.olderThan === "all" ? null : cutoffs[input.olderThan];
    const cutoffIso = cutoffDateKey ? startOfDay(cutoffDateKey) : null;
    const listClause = scopedListId ? "AND i.list_id = ?" : "";
    const queryParams: string[] = [
      input.spaceId,
      input.statusId,
      ...(scopedListId ? [scopedListId] : []),
      ...(cutoffIso ? [cutoffIso] : []),
    ];

    const rows = ctx.conn.db
      .prepare(
        `SELECT i.id, i.title, i.version
         FROM items i
         LEFT JOIN items parent ON parent.id = i.parent_id
         WHERE i.deleted_at IS NULL
           AND i.archived_at IS NULL
           AND i.space_id = ?
           AND i.status_id = ?
           ${listClause}
           AND ${IS_TOP_LEVEL_SQL}
           ${cutoffIso ? "AND i.completed_at IS NOT NULL AND i.completed_at < ?" : ""}
         ORDER BY i.completed_at ASC, i.id ASC`,
      )
      .all(...queryParams) as Array<{ id: string; title: string; version: number }>;

    if (rows.length === 0) {
      return { batchId: "", archivedCount: 0 };
    }

    const batchId = options.batchId ?? randomUUID();
    const archivedAt = ctx.nowIso();
    const targetIdSet = new Set(rows.map((r) => r.id));
    const cascadedIds = new Set<string>();
    let archivedCount = 0;

    for (const row of rows) {
      const perItemEffects: ItemUpdateEffects = {
        affectedSubtasks: 0,
        archivedBecauseNoCanceledStatus: false,
        openSubtaskIds: [],
        cascadedIds,
      };
      const updated = updateItemInternal(
        ctx,
        row.id,
        { archivedAt, waitingOn: null },
        {
          ...options,
          batchId,
          eventSummary: `Archived "${row.title}"`,
          itemEffects: perItemEffects,
        },
      );
      if (updated.version !== row.version) {
        archivedCount += 1;
      }
    }

    const extraCascadedSubtasks = Array.from(cascadedIds).filter(
      (sid) => !targetIdSet.has(sid),
    ).length;

    return {
      batchId: archivedCount > 0 || extraCascadedSubtasks > 0 ? batchId : "",
      archivedCount,
      ...(extraCascadedSubtasks > 0 ? { affectedSubtasks: extraCascadedSubtasks } : {}),
    };
  });
}

export function bulkDeleteItems(
  ctx: CoreContext,
  input: BulkDeleteItemsInput,
  options: MutationOptions = {},
): BulkDeleteItemsResult {
  const uniqueIds = Array.from(new Set(input.ids));
  return ctx.conn.transaction(() => {
    if (options.actor?.type === "agent" && !options.humanApproved && input.spaceId !== undefined) {
      ctx.assertAgentsAllowedForAgent(input.spaceId);
    }
    const roots: Item[] = [];
    for (const id of uniqueIds) {
      const existing = getItem(ctx, id);
      if (!existing) {
        throw new B4WorkError("NOT_FOUND", `Item not found: ${id}`);
      }
      if (options.actor?.type === "agent" && !options.humanApproved) {
        ctx.assertAgentsAllowedForAgent(existing.spaceId);
      }
      if (input.spaceId !== undefined && existing.spaceId !== input.spaceId) {
        throw new B4WorkError(
          "VALIDATION",
          `Item "${existing.title}" does not belong to Space "${input.spaceId ?? "none"}"`,
        );
      }
      roots.push(existing);
    }

    // Single deduplicated BFS across all selected roots -> delete deepest subtasks FIRST so:
    // 1) Selecting both a parent & child never throws NOT_FOUND
    // 2) undoBatch (ORDER BY seq DESC) restores parents BEFORE children
    // 3) redoBatch (ORDER BY seq ASC) re-deletes children BEFORE parents
    const depthById = new Map<string, number>();
    const itemById = new Map<string, Item>();
    const queue: Array<{ item: Item; depth: number }> = [];

    for (const root of roots) {
      if (!itemById.has(root.id)) {
        itemById.set(root.id, root);
        depthById.set(root.id, 0);
        queue.push({ item: root, depth: 0 });
      }
    }

    while (queue.length > 0) {
      const current = queue.shift();
      if (!current) break;
      const children = ctx.conn.db
        .prepare(
          `SELECT ${ITEM_COLUMNS_SQL} FROM items i WHERE i.parent_id = ? AND i.deleted_at IS NULL`,
        )
        .all(current.item.id) as unknown as ItemRow[];
      for (const row of children) {
        const child = mapItemRow(row);
        const nextDepth = current.depth + 1;
        const prevDepth = depthById.get(child.id);
        if (prevDepth === undefined || nextDepth > prevDepth) {
          depthById.set(child.id, nextDepth);
          itemById.set(child.id, child);
          queue.push({ item: child, depth: nextDepth });
        }
      }
    }

    const toDelete = Array.from(itemById.values()).sort(
      (a, b) => (depthById.get(b.id) ?? 0) - (depthById.get(a.id) ?? 0),
    );
    const affectedCycleIds = new Set<string>();
    if (!options.skipAutoFinalizeCycle) {
      for (const item of toDelete) {
        if (item.cycleId !== null) {
          affectedCycleIds.add(item.cycleId);
        }
      }
    }
    const batchId = options.batchId ?? randomUUID();
    const deletedAt = ctx.nowIso();

    if (!options.skipAutoFinalizeCycle) {
      for (const cid of affectedCycleIds) {
        ctx.freezeAutoCompletedCycleIfNeeded(cid, { ...options, batchId });
      }
    }

    const allItemIds = toDelete.map((item) => item.id);
    const linkedActiveFocus = findActiveFocusSessionsForItems(ctx, allItemIds);
    if (linkedActiveFocus.length > 0) {
      unlinkActiveFocusSessionsForItems(
        ctx,
        allItemIds,
        { ...options, batchId },
        linkedActiveFocus,
      );
    }

    for (const item of toDelete) {
      applyItemFieldMap(ctx, item, { deletedAt });
      ctx.recordEvent({
        options: { ...options, batchId },
        action: "item.deleted",
        entityType: "item",
        entityId: item.id,
        summary: `Deleted "${item.title}"`,
        patchBefore: { deletedAt: null },
        patchAfter: { deletedAt },
      });
    }

    if (options.actor?.type === "agent") {
      const parentIds = new Set<string>();
      for (const root of roots) {
        if (root.parentId !== null) parentIds.add(root.parentId);
      }
      for (const parentId of parentIds) {
        recordAgentSign(ctx, parentId, { ...options, batchId });
      }
    }

    return {
      batchId: toDelete.length > 0 ? batchId : "",
      deletedCount: toDelete.length,
    };
  });
}

// ---------------------------------------------------------------------------
// Atomic Space Item Template Instantiation (Parent + Ordered Subtask Checklist)
// ---------------------------------------------------------------------------

export function instantiateItemTemplate(
  ctx: CoreContext,
  input: InstantiateItemTemplateInput,
  options: MutationOptions = {},
): InstantiateItemTemplateResult {
  return ctx.conn.transaction(() => {
    const space = ctx.getSpace(input.spaceId);
    if (!space) {
      throw new B4WorkError("NOT_FOUND", `Space not found: ${input.spaceId}`);
    }
    if (options.actor?.type === "agent" && !options.humanApproved) {
      ctx.assertAgentsAllowedForAgent(space.id);
      assertAgentCanReferenceItemFields(ctx, {
        statusId: input.statusId,
        listId: input.listId,
        cycleId: input.cycleId,
        labelIds: input.labelIds,
      });
    }
    if (
      options.actor?.type === "agent" &&
      !options.allowInternalAgentFields &&
      input.meta !== undefined
    ) {
      assertAgentItemCreateMeta(input.meta);
    }
    const templates = listSpaceItemTemplates(ctx, space.id);
    const template = templates.find((t) => t.id === input.templateId);
    if (!template) {
      throw new B4WorkError("NOT_FOUND", `Item template not found: ${input.templateId}`);
    }

    if (input.cycleId !== undefined && input.cycleId !== null) {
      ctx.assertModuleEnabled("cycles", space.id);
    }

    // Resolve statusId, enforcing that agents may ONLY instantiate into open statuses!
    const spaceStatusRows = ctx.conn.db
      .prepare("SELECT * FROM statuses WHERE space_id = ? ORDER BY is_default DESC, position ASC")
      .all(space.id) as unknown as StatusRow[];
    const spaceStatuses = spaceStatusRows.map(mapStatusRow);
    const defaultOpenStatus =
      spaceStatuses.find((s) => s.group !== "done" && s.group !== "canceled") ?? null;

    let resolvedStatusId: string | null = input.statusId ?? null;
    if (options.actor?.type === "agent") {
      if (resolvedStatusId !== null) {
        const chosen = spaceStatuses.find((s) => s.id === resolvedStatusId);
        if (!chosen) {
          throw new B4WorkError(
            "VALIDATION",
            `Status "${resolvedStatusId}" does not belong to Space "${space.id}"`,
          );
        }
        if (chosen.group === "done" || chosen.group === "canceled") {
          throw new B4WorkError(
            "FORBIDDEN",
            "Agents may only instantiate templates into open statuses",
          );
        }
      } else {
        if (!defaultOpenStatus) {
          throw new B4WorkError(
            "VALIDATION",
            `Space "${space.name}" has no open status available for template instantiation`,
          );
        }
        resolvedStatusId = defaultOpenStatus.id;
      }
    }

    // Gracefully skip deleted or out-of-scope labels so deleting a label never breaks a template,
    // while strictly validating explicitly supplied override labels and merging cleanly without duplicates.
    const dedupedTemplateLabels = Array.from(new Set(template.labelIds));
    const validTemplateLabelIds = filterValidLabelsForSpaceMove(
      ctx,
      dedupedTemplateLabels,
      space.id,
    );
    const skippedLabelIds = dedupedTemplateLabels.filter(
      (lid) => !validTemplateLabelIds.includes(lid),
    );
    const validatedInputLabelIds =
      input.labelIds !== undefined ? validateLabelIdsForSpace(ctx, input.labelIds, space.id) : [];
    const mergedLabelIds = Array.from(
      new Set([...validTemplateLabelIds, ...validatedInputLabelIds]),
    );

    const trimmedTitle = input.title?.trim();
    const resolvedTitle = trimmedTitle && trimmedTitle.length > 0 ? trimmedTitle : template.title;
    const resolvedPriority =
      input.priority !== undefined && input.priority !== "none"
        ? input.priority
        : template.priority;

    const batchId = options.batchId ?? randomUUID();
    const batchOpts: MutationOptions = { ...options, batchId, allowInternalAgentFields: true };

    // Strict creation order: parent FIRST (seq N), subtasks in exact order (seq N+1..N+K).
    // Guarantees undoBatch (seq DESC) deletes subtasks before parent, and redoBatch (seq ASC)
    // restores parent before subtasks with zero orphan or parent-not-found conflicts!
    const parent = createItem(
      ctx,
      {
        spaceId: space.id,
        type: "task",
        title: resolvedTitle,
        description: template.description,
        statusId: resolvedStatusId,
        priority: resolvedPriority,
        labelIds: mergedLabelIds,
        ...(input.listId !== undefined ? { listId: input.listId } : {}),
        cycleId: input.cycleId ?? null,
        scheduledFor: input.scheduledFor ?? null,
        ...(input.startTime !== undefined ? { startTime: input.startTime } : {}),
        dueAt: input.dueAt ?? null,
        estimatedMinutes: input.estimatedMinutes ?? null,
        daySlot: input.daySlot ?? null,
        repeatRule: input.repeatRule ?? null,
        waitingOn: input.waitingOn ?? null,
        waitingNote: input.waitingNote ?? null,
        agentRef: input.agentRef ?? null,
        meta: {
          ...(input.meta ?? {}),
          templateId: template.id,
          templateName: template.name,
        },
      },
      batchOpts,
    );

    const subtaskStatusId =
      findDefaultSubtaskStatus(ctx, space.id)?.id ?? defaultOpenStatus?.id ?? null;
    const subtasks: Item[] = [];
    for (const subTitle of template.subtasks) {
      const sub = createItem(
        ctx,
        {
          spaceId: space.id,
          parentId: parent.id,
          type: "task",
          title: subTitle,
          statusId: subtaskStatusId,
          priority: "none",
          labelIds: [],
        },
        batchOpts,
      );
      subtasks.push(sub);
    }

    return {
      item: parent,
      subtasks,
      batchId,
      skippedLabelIds,
    };
  });
}

function buildDuplicateTitle(rawTitle: string): string {
  const suffix = " (copy)";
  const trimmed = rawTitle.trim();
  if (trimmed.length + suffix.length <= 240) return `${trimmed}${suffix}`;
  // Slice by Unicode code points so emoji/astral surrogate pairs are never split at the 240 UTF-16 limit!
  const maxBaseUnits = 240 - suffix.length;
  let out = "";
  for (const ch of trimmed) {
    if (out.length + ch.length > maxBaseUnits) break;
    out += ch;
  }
  return `${out.trimEnd()}${suffix}`;
}

/**
 * Atomically duplicates an item and (optionally) up to `MAX_DUPLICATE_SUBTASKS` (25) active
 * direct subtasks under ONE undoable/redoable `batchId`.
 *
 * Strict invariants:
 * - Parent is created FIRST (`seq N`), subtasks SECOND (`seq N+1..N+K`) so `undoBatch` deletes
 *   subtasks before parent and `redoBatch` restores parent before subtasks with zero conflicts.
 * - Always creates items in an OPEN status (remapping `done`/`canceled` to the Space's default
 *   open status; throws VALIDATION if the Space has no open status).
 * - Resets ephemeral / completion / external-sync / handoff / blocker state (`completedAt`,
 *   `archivedAt`, `externalRef`, `waitingOn`, `waitingNote`, `agentRef`, `blockedByIds`, `meta`).
 * - Respects `cycles` module gating on `cycleId` and filters stale labels cleanly.
 */
export function duplicateItem(
  ctx: CoreContext,
  input: DuplicateItemInput,
  options: MutationOptions = {},
): DuplicateItemResult {
  return ctx.conn.transaction(() => {
    const source = getItem(ctx, input.id);
    if (!source) {
      throw new B4WorkError("NOT_FOUND", `Item not found: ${input.id}`);
    }
    if (options.actor?.type === "agent" && !options.humanApproved) {
      ctx.assertAgentsAllowedForAgent(source.spaceId);
      assertSpaceNotArchivedForAgent(ctx, source.spaceId, options);
    }

    let defaultOpenStatusId: string | null = null;
    let targetParentStatusId: string | null = null;
    const statusById = new Map<string, Status>();

    if (source.spaceId !== null) {
      const spaceStatusRows = ctx.conn.db
        .prepare("SELECT * FROM statuses WHERE space_id = ? ORDER BY is_default DESC, position ASC")
        .all(source.spaceId) as unknown as StatusRow[];
      const spaceStatuses = spaceStatusRows.map(mapStatusRow);
      for (const st of spaceStatuses) statusById.set(st.id, st);
      const defaultOpen =
        spaceStatuses.find((s) => s.group !== "done" && s.group !== "canceled") ?? null;
      if (!defaultOpen) {
        throw new B4WorkError(
          "VALIDATION",
          "Cannot duplicate item: Space has no open status available",
        );
      }
      defaultOpenStatusId = defaultOpen.id;
      const sourceStatus = source.statusId ? (statusById.get(source.statusId) ?? null) : null;
      targetParentStatusId =
        sourceStatus && sourceStatus.group !== "done" && sourceStatus.group !== "canceled"
          ? sourceStatus.id
          : defaultOpen.id;
    }

    // Carry listId when the list is still active in the same Space
    const targetListId = resolveCarriedListId(ctx, source.spaceId, source.listId);

    // Carry cycleId only when cycles module is enabled for the Space and the cycle is still active in that Space
    let targetCycleId: string | null = null;
    if (
      source.cycleId !== null &&
      source.spaceId !== null &&
      ctx.isModuleEnabled("cycles", source.spaceId)
    ) {
      const cyc = ctx.getCycle(source.cycleId);
      if (cyc && cyc.spaceId === source.spaceId) {
        targetCycleId = cyc.id;
      }
    }

    // Preserve parentId only if parent is still active and non-archived
    let targetParentId: string | null = null;
    if (source.parentId !== null) {
      const existingParent = getItem(ctx, source.parentId);
      if (existingParent && existingParent.archivedAt === null) {
        targetParentId = existingParent.id;
      }
    }

    // The copy of a request has not arrived
    const requests = getRequestFields(ctx, source);
    const targetFields = { ...source.fields };
    if (requests) delete targetFields[requests.arrived];

    const scheduledFor =
      input.scheduledFor !== undefined ? input.scheduledFor : source.scheduledFor;
    const targetType: ItemType =
      source.type === "intake" && source.spaceId === null && scheduledFor !== null
        ? "task"
        : source.type;
    const targetTitle = input.title ? input.title.trim() : buildDuplicateTitle(source.title);
    const parentLabels = filterValidLabelsForSpaceMove(ctx, source.labelIds, source.spaceId);

    const batchId = options.batchId ?? randomUUID();
    const batchOpts: MutationOptions = { ...options, batchId, allowInternalAgentFields: true };
    const defaultSource = options.actor?.type === "agent" ? "agent" : "user";
    // Preserve untrusted external provenance (`source: "sense"`) on duplicates so prompt-injection
    // guardrails (`tainted=true`) are never bypassed by duplicating a synced external item!
    const parentSource = source.source === "sense" ? "sense" : defaultSource;

    const sourceStartTime = readItemStartTime(source.meta);
    // 1. Create parent FIRST
    const duplicatedParent = createItemInternal(
      ctx,
      {
        spaceId: source.spaceId,
        type: targetType,
        title: targetTitle,
        description: source.description,
        statusId: targetParentStatusId,
        priority: source.priority,
        listId: targetListId,
        cycleId: targetCycleId,
        labelIds: parentLabels,
        blockedByIds: [],
        repeatRule: targetParentId !== null ? null : source.repeatRule,
        scheduledFor,
        dueAt: source.dueAt,
        estimatedMinutes: source.estimatedMinutes,
        daySlot: source.daySlot,
        parentId: targetParentId,
        waitingOn: null,
        waitingNote: null,
        agentRef: null,
        fields: targetFields,
        meta: {
          duplicatedFromItemId: source.id,
          ...(sourceStartTime ? { startTime: sourceStartTime } : {}),
          ...(readItemLinks(source.meta).length > 0 ? { links: readItemLinks(source.meta) } : {}),
        },
        source: parentSource,
      },
      batchOpts,
      { preserveExistingRepeatRule: true, preserveExistingFields: true },
    );

    // 2. Create up to MAX_DUPLICATE_SUBTASKS (25) active non-archived direct subtasks SECOND
    const subtasks: Item[] = [];
    let truncatedSubtaskCount = 0;

    if (input.includeSubtasks !== false) {
      const subRows = ctx.conn.db
        .prepare(
          `SELECT ${ITEM_COLUMNS_SQL}
           FROM items i
           LEFT JOIN spaces s ON s.id = i.space_id
           WHERE i.parent_id = ?
             AND i.deleted_at IS NULL
             AND i.archived_at IS NULL
             AND (i.space_id IS NULL OR s.deleted_at IS NULL)
           ORDER BY (i.sibling_position IS NULL) ASC, i.sibling_position ASC, i.created_at ASC, i.rowid ASC`,
        )
        .all(source.id) as unknown as ItemRow[];

      const cappedRows = subRows.slice(0, MAX_DUPLICATE_SUBTASKS);
      truncatedSubtaskCount = Math.max(0, subRows.length - MAX_DUPLICATE_SUBTASKS);

      const defaultSubtaskOpenId =
        source.spaceId !== null
          ? (findDefaultSubtaskStatus(ctx, source.spaceId)?.id ?? defaultOpenStatusId)
          : null;

      for (const row of cappedRows) {
        const subSrc = mapItemRow(row);
        const subStatus = subSrc.statusId ? (statusById.get(subSrc.statusId) ?? null) : null;
        const targetSubStatusId =
          source.spaceId !== null
            ? subStatus && subStatus.group !== "done" && subStatus.group !== "canceled"
              ? subStatus.id
              : defaultSubtaskOpenId
            : null;
        const subLabels = filterValidLabelsForSpaceMove(ctx, subSrc.labelIds, source.spaceId);
        const subSource =
          subSrc.source === "sense" || source.source === "sense" ? "sense" : defaultSource;
        const copiedSub = createItemInternal(
          ctx,
          {
            spaceId: source.spaceId,
            parentId: duplicatedParent.id,
            type: "task",
            title: subSrc.title,
            description: subSrc.description,
            statusId: targetSubStatusId,
            priority: subSrc.priority,
            cycleId: null,
            labelIds: subLabels,
            blockedByIds: [],
            repeatRule: null,
            scheduledFor: null,
            dueAt: null,
            estimatedMinutes: subSrc.estimatedMinutes,
            daySlot: null,
            waitingOn: null,
            waitingNote: null,
            agentRef: null,
            fields: { ...subSrc.fields },
            meta: {
              duplicatedFromItemId: subSrc.id,
              ...(readItemLinks(subSrc.meta).length > 0
                ? { links: readItemLinks(subSrc.meta) }
                : {}),
            },
            source: subSource,
          },
          batchOpts,
          { preserveExistingFields: true },
        );
        subtasks.push(copiedSub);
      }
    }

    return {
      item: duplicatedParent,
      subtasks,
      batchId,
      truncatedSubtaskCount,
    };
  });
}

// ---------------------------------------------------------------------------
// Idempotent External Sense Upsert
// ---------------------------------------------------------------------------

function wasDeletedByUndoCreate(ctx: CoreContext, itemId: string): boolean {
  const latest = ctx.conn.db
    .prepare(
      `SELECT action, undoes_seq FROM event_log
       WHERE entity_type = 'item' AND entity_id = ?
       ORDER BY seq DESC
       LIMIT 1`,
    )
    .get(itemId) as { action: string; undoes_seq: number | null } | undefined;
  if (latest?.action !== "event.undone" || latest.undoes_seq === null) return false;
  let cursor: number | null = latest.undoes_seq;
  for (let hops = 0; hops < 20 && cursor !== null; hops += 1) {
    const target = ctx.conn.db
      .prepare("SELECT action, undoes_seq FROM event_log WHERE seq = ?")
      .get(cursor) as { action: string; undoes_seq: number | null } | undefined;
    if (!target) return false;
    if (target.action !== "event.undone") return target.action === "item.created";
    cursor = target.undoes_seq;
  }
  return false;
}

export function upsertExternalItem(
  ctx: CoreContext,
  input: CreateItemInput & { source: "sense" | "agent"; externalRef: string },
  options: MutationOptions = {},
): { item: Item; action: "created" | "updated" | "skipped" } {
  return ctx.conn.transaction(() => {
    // Include soft-deleted rows so a deleted external item is NEVER resurrected (and undo never hits UNIQUE errors!).
    // An item whose creation was simply undone (e.g. Undo on a GitHub sync) is NOT an explicit user delete.
    const existingRows = ctx.conn.db
      .prepare(
        `SELECT ${ITEM_COLUMNS_SQL}
         FROM items i
         WHERE i.source = ? AND i.external_ref = ?
         ORDER BY (i.deleted_at IS NULL) DESC, i.updated_at DESC, i.rowid DESC`,
      )
      .all(input.source, input.externalRef) as unknown as ItemRow[];

    const hasEstimatedMinutes =
      Object.hasOwn(input, "estimatedMinutes") && input.estimatedMinutes !== undefined;
    const parsedIncomingSchedule =
      input.scheduledFor !== undefined && input.scheduledFor !== null
        ? parseScheduledForInput(input.scheduledFor)
        : null;
    const incomingScheduledFor =
      input.scheduledFor === undefined || input.scheduledFor === null
        ? null
        : (parsedIncomingSchedule?.dateKey ?? input.scheduledFor);
    const reconciledIncoming = reconcileScheduleAndWaiting(
      { scheduledFor: null, waitingOn: null },
      { scheduledFor: incomingScheduledFor, waitingOn: input.waitingOn ?? null },
    );
    const hasIncomingEndDate =
      input.meta !== undefined &&
      Object.hasOwn(input.meta, "endDate") &&
      input.meta.endDate !== undefined;
    const incomingEndDate: string | null =
      hasIncomingEndDate && typeof input.meta?.endDate === "string" && input.meta.endDate.length > 0
        ? input.meta.endDate
        : null;

    const hasIncomingStartTime =
      input.startTime !== undefined ||
      (parsedIncomingSchedule?.startTime !== undefined &&
        parsedIncomingSchedule.startTime !== null) ||
      (input.meta !== undefined &&
        Object.hasOwn(input.meta, "startTime") &&
        input.meta.startTime !== undefined);
    let incomingStartTime: string | null = null;
    if (input.startTime !== undefined) {
      incomingStartTime =
        input.startTime === null ? null : (normalizeStartTime(input.startTime) ?? input.startTime);
    } else if (parsedIncomingSchedule?.startTime) {
      incomingStartTime = parsedIncomingSchedule.startTime;
    } else if (input.meta && Object.hasOwn(input.meta, "startTime")) {
      const raw = input.meta.startTime;
      incomingStartTime =
        raw === null || raw === undefined || raw === ""
          ? null
          : typeof raw === "string"
            ? (normalizeStartTime(raw) ?? raw)
            : null;
    }

    const incomingSnapshot: Record<string, unknown> = {
      title: input.title,
      description: input.description ?? "",
      scheduledFor: reconciledIncoming.scheduledFor,
      waitingOn: reconciledIncoming.waitingOn,
      waitingNote: input.waitingNote ?? null,
      agentRef: input.agentRef ?? null,
      ...(hasEstimatedMinutes ? { estimatedMinutes: input.estimatedMinutes } : {}),
      ...(hasIncomingEndDate ? { endDate: incomingEndDate } : {}),
      ...(hasIncomingStartTime ? { startTime: incomingStartTime } : {}),
    };

    const existingRow =
      existingRows.find((row) => row.deleted_at === null) ??
      existingRows.find((row) => !wasDeletedByUndoCreate(ctx, row.id));

    if (!existingRow) {
      const created = createItem(
        ctx,
        {
          ...input,
          meta: { ...(input.meta ?? {}), _syncedSnapshot: incomingSnapshot },
        },
        options,
      );
      return { item: created, action: "created" };
    }

    let existing = mapItemRow(existingRow);
    let restoredFromConnectorCancel = false;
    if (existing.deletedAt !== null) {
      if (
        existing.meta._canceledByConnector === true &&
        existing.completedAt === null &&
        existing.archivedAt === null &&
        (existing.spaceId === null || ctx.getSpace(existing.spaceId) !== null)
      ) {
        const restored = restoreConnectorCanceledItem(ctx, existing.id, options);
        if (!restored) {
          return { item: existing, action: "skipped" };
        }
        existing = restored;
        restoredFromConnectorCancel = true;
      } else {
        return { item: existing, action: "skipped" };
      }
    }

    // Never resurrect completed, archived items, or items in archived Spaces!
    if (
      existing.completedAt !== null ||
      existing.archivedAt !== null ||
      (existing.spaceId !== null && !ctx.getSpace(existing.spaceId))
    ) {
      return { item: existing, action: "skipped" };
    }

    const prevSnap =
      existing.meta._syncedSnapshot && typeof existing.meta._syncedSnapshot === "object"
        ? (existing.meta._syncedSnapshot as Record<string, unknown>)
        : null;

    const patch: UpdateItemInput = {};
    let changed = false;

    // Update a field ONLY if the external source actually changed it from the last synced snapshot
    // (preserving manual user reschedules, cleared waitingOn, or custom edits!).
    const shouldSyncField = <K extends keyof typeof incomingSnapshot>(
      key: K,
      currentVal: unknown,
    ): boolean => {
      const nextVal = incomingSnapshot[key];
      if (deepEqual(nextVal, currentVal)) return false;
      if (!prevSnap) return true;
      return !deepEqual(nextVal, prevSnap[key]);
    };

    if (input.title && shouldSyncField("title", existing.title)) {
      patch.title = input.title;
      changed = true;
    }
    if (input.description !== undefined && shouldSyncField("description", existing.description)) {
      patch.description = input.description;
      changed = true;
    }
    if (
      input.scheduledFor !== undefined &&
      shouldSyncField("scheduledFor", existing.scheduledFor)
    ) {
      patch.scheduledFor = incomingScheduledFor;
      changed = true;
    }
    if (input.waitingOn !== undefined && shouldSyncField("waitingOn", existing.waitingOn)) {
      patch.waitingOn = input.waitingOn;
      changed = true;
    }
    if (input.waitingNote !== undefined && shouldSyncField("waitingNote", existing.waitingNote)) {
      patch.waitingNote = input.waitingNote;
      changed = true;
    }
    if (input.agentRef !== undefined && shouldSyncField("agentRef", existing.agentRef)) {
      patch.agentRef = input.agentRef;
      changed = true;
    }
    if (hasEstimatedMinutes && !deepEqual(input.estimatedMinutes, existing.estimatedMinutes)) {
      const hadTrackedEstimate = prevSnap !== null && Object.hasOwn(prevSnap, "estimatedMinutes");
      const canSyncEstimate = hadTrackedEstimate
        ? !deepEqual(input.estimatedMinutes, prevSnap.estimatedMinutes)
        : existing.estimatedMinutes === null && input.estimatedMinutes !== null;
      if (canSyncEstimate) {
        patch.estimatedMinutes = input.estimatedMinutes;
        changed = true;
      }
    }

    const incomingMetaClean: Record<string, unknown> = {};
    if (input.meta) {
      for (const [k, v] of Object.entries(input.meta)) {
        if (v !== undefined) incomingMetaClean[k] = v;
      }
    }
    delete incomingMetaClean.endDate;
    delete incomingMetaClean.startTime;

    const existingEndDate =
      typeof existing.meta.endDate === "string" && existing.meta.endDate.length > 0
        ? existing.meta.endDate
        : null;
    const hadTrackedEndDate = prevSnap !== null && Object.hasOwn(prevSnap, "endDate");
    let deleteMergedEndDate = false;
    if (hasIncomingEndDate) {
      const canSyncEndDate = hadTrackedEndDate
        ? !deepEqual(incomingEndDate, prevSnap.endDate)
        : prevSnap === null || (existingEndDate === null && incomingEndDate !== null);
      if (canSyncEndDate) {
        incomingMetaClean.endDate = incomingEndDate;
      }
    } else if (hadTrackedEndDate && prevSnap.endDate !== null) {
      deleteMergedEndDate = true;
    }

    const existingStartTime = readItemStartTime(existing.meta);
    const hadTrackedStartTime = prevSnap !== null && Object.hasOwn(prevSnap, "startTime");
    if (hasIncomingStartTime) {
      const canSyncStartTime = hadTrackedStartTime
        ? !deepEqual(incomingStartTime, prevSnap.startTime)
        : prevSnap === null || (existingStartTime === null && incomingStartTime !== null);
      if (canSyncStartTime) {
        incomingMetaClean.startTime = incomingStartTime;
      }
    } else if (hadTrackedStartTime && prevSnap.startTime !== null) {
      incomingMetaClean.startTime = null;
    }

    const mergedMeta: Record<string, unknown> = {
      ...existing.meta,
      ...incomingMetaClean,
      _syncedSnapshot: incomingSnapshot,
    };
    if (deleteMergedEndDate) {
      delete mergedMeta.endDate;
    }

    const nextMeta = normalizeItemMeta(mergedMeta, {
      allowAppSchemes: (options.actor?.type ?? "user") === "user",
      existingLinks: readItemLinks(existing.meta),
    });
    if (!deepEqual(nextMeta, existing.meta)) {
      patch.meta = nextMeta;
      changed = true;
    }

    if (!changed) {
      return { item: existing, action: restoredFromConnectorCancel ? "updated" : "skipped" };
    }

    const updated = updateItem(ctx, existing.id, patch, options);
    return { item: updated, action: "updated" };
  });
}

export function getActiveExternalItem(
  ctx: CoreContext,
  source: ItemSource,
  externalRef: string,
): Item | null {
  const row = ctx.conn.db
    .prepare(
      `SELECT ${ITEM_COLUMNS_SQL}
       FROM items i
       LEFT JOIN spaces s ON s.id = i.space_id
       WHERE i.source = ? AND i.external_ref = ?
         AND i.deleted_at IS NULL
         AND (i.space_id IS NULL OR s.deleted_at IS NULL)
       ORDER BY i.updated_at DESC
       LIMIT 1`,
    )
    .get(source, externalRef) as unknown as ItemRow | undefined;
  return row ? mapItemRow(row) : null;
}

export function cancelExternalItem(
  ctx: CoreContext,
  source: "sense" | "agent",
  externalRef: string,
  options: MutationOptions = {},
): boolean {
  return ctx.conn.transaction(() => {
    const existing = getActiveExternalItem(ctx, source, externalRef);
    if (
      !existing ||
      existing.completedAt !== null ||
      existing.archivedAt !== null ||
      (existing.spaceId !== null && !ctx.getSpace(existing.spaceId))
    ) {
      return false;
    }
    updateItem(
      ctx,
      existing.id,
      { meta: { ...existing.meta, _canceledByConnector: true } },
      options,
    );
    deleteItem(ctx, existing.id, options);
    return true;
  });
}

// ---------------------------------------------------------------------------
// Internal Invariants & Field Map Persistence (shared with events.ts Undo)
// ---------------------------------------------------------------------------

export function assertValidParent(ctx: CoreContext, itemId: string, parentId: string): void {
  if (itemId === parentId) {
    throw new B4WorkError("VALIDATION", "An item can't be a subtask of itself.");
  }
  const visited = new Set<string>([itemId]);
  let cursor: string | null = parentId;
  while (cursor !== null) {
    if (visited.has(cursor)) {
      throw new B4WorkError(
        "VALIDATION",
        "That would put these items in a loop, so it can't be a subtask of that item.",
      );
    }
    visited.add(cursor);
    const row = ctx.conn.db
      .prepare(
        `SELECT i.parent_id, i.deleted_at, s.deleted_at AS space_deleted_at
         FROM items i
         LEFT JOIN spaces s ON s.id = i.space_id
         WHERE i.id = ?`,
      )
      .get(cursor) as
      | { parent_id: string | null; deleted_at: string | null; space_deleted_at: string | null }
      | undefined;
    if (!row || row.deleted_at !== null || row.space_deleted_at !== null) {
      if (cursor === parentId) {
        throw new B4WorkError("NOT_FOUND", `Parent item not found: ${parentId}`);
      }
      break;
    }
    cursor = row.parent_id;
  }
}

export function assertNoDependencyCycle(
  ctx: CoreContext,
  itemId: string,
  candidateBlockerIds: readonly string[],
): void {
  const stack: string[] = [...candidateBlockerIds];
  const visited = new Set<string>();
  while (stack.length > 0) {
    const curr = stack.pop();
    if (!curr) continue;
    if (curr === itemId) {
      throw new B4WorkError(
        "VALIDATION",
        "That would make these items block each other in a loop.",
      );
    }
    if (visited.has(curr)) continue;
    visited.add(curr);
    // Traverse through completed, archived, and deleted-Space non-deleted items so reopening/restoring
    // can NEVER materialize a latent blocking cycle! Only soft-deleted rows stop traversal.
    const row = ctx.conn.db
      .prepare("SELECT blocked_by_ids_json, deleted_at FROM items WHERE id = ?")
      .get(curr) as { blocked_by_ids_json: string | null; deleted_at: string | null } | undefined;
    if (!row || row.deleted_at !== null) continue;
    if (!row.blocked_by_ids_json || row.blocked_by_ids_json === "[]") continue;
    let nextIds: unknown;
    try {
      nextIds = JSON.parse(row.blocked_by_ids_json);
    } catch {
      continue;
    }
    if (Array.isArray(nextIds)) {
      for (const next of nextIds) {
        if (typeof next === "string" && next) {
          stack.push(next);
        }
      }
    }
  }
}

function validateBlockedByIds(
  ctx: CoreContext,
  itemId: string,
  rawIds: readonly string[],
  existingIds: readonly string[] = [],
): string[] {
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const id of rawIds) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    deduped.push(id);
  }
  if (deduped.length > 20) {
    throw new B4WorkError("VALIDATION", "An item can be blocked by at most 20 items");
  }
  const existingSet = new Set(existingIds);
  const valid: string[] = [];
  for (const bid of deduped) {
    if (bid === itemId) {
      throw new B4WorkError("VALIDATION", "An item can't block itself.");
    }
    const blocker = getItem(ctx, bid);
    if (!blocker) {
      if (existingSet.has(bid)) {
        // Silently prune stale ID left from a deleted blocker or deleted Space
        continue;
      }
      throw new B4WorkError("NOT_FOUND", `Blocker item not found: ${bid}`);
    }
    if (blocker.archivedAt !== null) {
      if (existingSet.has(bid)) {
        continue;
      }
      throw new B4WorkError(
        "VALIDATION",
        "An archived item can't be a blocker. Restore it from the archive first.",
      );
    }
    valid.push(bid);
  }
  if (valid.length > 0) {
    assertNoDependencyCycle(ctx, itemId, valid);
  }
  return valid;
}

export function applyItemFieldMap(
  ctx: CoreContext,
  existing: Item,
  fields: Record<string, unknown>,
): Item {
  let parentTitle = existing.parentTitle ?? null;
  if ("parentId" in fields) {
    const nextParentId = (fields.parentId as string | null | undefined) ?? null;
    if (nextParentId === null) {
      parentTitle = null;
    } else if (nextParentId !== existing.parentId) {
      const parentRow = ctx.conn.db
        .prepare("SELECT title FROM items WHERE id = ? AND deleted_at IS NULL")
        .get(nextParentId) as { title: string } | undefined;
      parentTitle = parentRow?.title ?? null;
    }
  }

  const updated: Item = {
    ...existing,
    ...(fields as Partial<Item>),
    parentTitle,
    version: existing.version + 1,
    updatedAt: ctx.nowIso(),
  };

  ctx.conn.db
    .prepare(
      `UPDATE items
       SET space_id = ?, type = ?, title = ?, description = ?, status_id = ?, priority = ?,
           waiting_on = ?, waiting_note = ?, agent_ref = ?, repeat_rule_json = ?, list_id = ?, cycle_id = ?,
           label_ids_json = ?, blocked_by_ids_json = ?, scheduled_for = ?, due_at = ?,
           estimated_minutes = ?, day_slot = ?, parent_id = ?, position = ?, sibling_position = ?,
           fields_json = ?, meta_json = ?, completed_at = ?, archived_at = ?, deleted_at = ?,
           version = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(
      updated.spaceId,
      updated.type,
      updated.title,
      updated.description,
      updated.statusId,
      updated.priority,
      updated.waitingOn,
      updated.waitingNote,
      updated.agentRef,
      updated.repeatRule ? JSON.stringify(updated.repeatRule) : null,
      updated.listId ?? null,
      updated.cycleId,
      JSON.stringify(updated.labelIds),
      JSON.stringify(updated.blockedByIds),
      updated.scheduledFor,
      updated.dueAt,
      updated.estimatedMinutes,
      updated.daySlot,
      updated.parentId,
      updated.position,
      updated.siblingPosition ?? null,
      JSON.stringify(updated.fields),
      JSON.stringify(updated.meta),
      updated.completedAt,
      updated.archivedAt,
      updated.deletedAt,
      updated.version,
      updated.updatedAt,
      updated.id,
    );

  return updated;
}

function getStatusGroup(ctx: CoreContext, statusId: string): StatusGroup | null {
  const row = ctx.conn.db.prepare('SELECT "group" FROM statuses WHERE id = ?').get(statusId) as
    | { group: string }
    | undefined;
  return row ? (row.group as StatusGroup) : null;
}

export function crossSpaceSubtaskError(
  ctx: Pick<CoreContext, "getSpace">,
  parentSpaceId: string | null,
): B4WorkError {
  if (parentSpaceId !== null) {
    const parentSpaceName = ctx.getSpace(parentSpaceId)?.name;
    if (parentSpaceName) {
      return new B4WorkError(
        "VALIDATION",
        `A subtask has to stay in the same Space as its parent item ("${parentSpaceName}").`,
      );
    }
  }
  return new B4WorkError(
    "VALIDATION",
    parentSpaceId === null
      ? "A subtask has to stay in the same Space as its parent item (which is not in a Space)."
      : "A subtask has to stay in the same Space as its parent item.",
  );
}

export function findStatusInSpaceByGroup(
  ctx: CoreContext,
  spaceId: string,
  group: StatusGroup,
): Status | null {
  const row = ctx.conn.db
    .prepare(
      'SELECT * FROM statuses WHERE space_id = ? AND "group" = ? ORDER BY position ASC, rowid ASC LIMIT 1',
    )
    .get(spaceId, group) as unknown as StatusRow | undefined;
  return row ? mapStatusRow(row) : null;
}

/**
 * Status to reopen a completed item into: first `todo` status, else the Space's open default
 * status (where new items start), else the first open status (`backlog` or `in_progress`).
 */
export function findReopenStatusInSpace(ctx: CoreContext, spaceId: string): Status | null {
  const todo = findStatusInSpaceByGroup(ctx, spaceId, "todo");
  if (todo) return todo;
  const openRow = ctx.conn.db
    .prepare(
      `SELECT * FROM statuses
       WHERE space_id = ? AND "group" NOT IN ('done', 'canceled')
       ORDER BY is_default DESC, position ASC, rowid ASC
       LIMIT 1`,
    )
    .get(spaceId) as unknown as StatusRow | undefined;
  return openRow ? mapStatusRow(openRow) : null;
}

/** First `todo` status for a subtask, falling back cleanly if the Space has no `todo` status. */
function findDefaultSubtaskStatus(ctx: CoreContext, spaceId: string): Status | null {
  const todo = findStatusInSpaceByGroup(ctx, spaceId, "todo");
  if (todo) return todo;
  const backlog = findStatusInSpaceByGroup(ctx, spaceId, "backlog");
  if (backlog) return backlog;
  const openRow = ctx.conn.db
    .prepare(
      `SELECT * FROM statuses
       WHERE space_id = ? AND "group" NOT IN ('done', 'canceled')
       ORDER BY is_default DESC, position ASC, rowid ASC
       LIMIT 1`,
    )
    .get(spaceId) as unknown as StatusRow | undefined;
  if (openRow) return mapStatusRow(openRow);
  const anyRow = ctx.conn.db
    .prepare(
      "SELECT * FROM statuses WHERE space_id = ? ORDER BY is_default DESC, position ASC, rowid ASC LIMIT 1",
    )
    .get(spaceId) as unknown as StatusRow | undefined;
  return anyRow ? mapStatusRow(anyRow) : null;
}

/** First status of a subtask's plain kind (`backlog` folds into `todo`). */
function findSubtaskStatusForGroup(
  ctx: CoreContext,
  spaceId: string,
  group: StatusGroup,
): Status | null {
  const target = subtaskStatusGroup(group);
  const matched = findStatusInSpaceByGroup(ctx, spaceId, target);
  if (matched) return matched;
  return target === "todo" ? findDefaultSubtaskStatus(ctx, spaceId) : null;
}

interface ResolvedStatusMove {
  statusId: string | null;
  canceledFallback: boolean;
  restoredCanceledFromFallback: boolean;
}

function resolveStatusForSpace(
  ctx: CoreContext,
  spaceId: string | null,
  requestedStatusId: string | null,
  previousStatusId: string | null,
  wasCanceledFallback = false,
  isCompleted = false,
  isSubtask = false,
): ResolvedStatusMove {
  if (spaceId === null) {
    if (requestedStatusId !== null) {
      throw new B4WorkError(
        "VALIDATION",
        "Items without a Space don't have a status. Move the item into a Space first.",
      );
    }
    const prevGroup = previousStatusId ? getStatusGroup(ctx, previousStatusId) : null;
    return {
      statusId: null,
      canceledFallback: !isCompleted && (prevGroup === "canceled" || wasCanceledFallback),
      restoredCanceledFromFallback: false,
    };
  }

  if (requestedStatusId !== null) {
    const row = ctx.conn.db
      .prepare('SELECT id, "group" FROM statuses WHERE id = ? AND space_id = ?')
      .get(requestedStatusId, spaceId) as { id: string; group: StatusGroup } | undefined;
    if (!row) {
      throw new B4WorkError(
        "VALIDATION",
        "That status belongs to another Space. Choose a status from this Space.",
      );
    }
    const canonical = isSubtask
      ? (findSubtaskStatusForGroup(ctx, spaceId, row.group)?.id ?? row.id)
      : row.id;
    return {
      statusId: canonical,
      canceledFallback: false,
      restoredCanceledFromFallback: false,
    };
  }

  // If moving across spaces, completed items always aim for a "done" status first (even when leaving
  // a Space whose "done" status was deleted); open items match their previous status group (or recover
  // a prior canceled fallback).
  const prevGroup = isCompleted
    ? "done"
    : previousStatusId
      ? getStatusGroup(ctx, previousStatusId)
      : null;
  if (wasCanceledFallback && !isCompleted) {
    const canceledMatch = findStatusInSpaceByGroup(ctx, spaceId, "canceled");
    if (canceledMatch) {
      return {
        statusId: canceledMatch.id,
        canceledFallback: false,
        restoredCanceledFromFallback: true,
      };
    }
  }
  if (prevGroup) {
    const matched = isSubtask
      ? findSubtaskStatusForGroup(ctx, spaceId, prevGroup)
      : findStatusInSpaceByGroup(ctx, spaceId, prevGroup);
    if (matched) {
      return {
        statusId: matched.id,
        canceledFallback: false,
        restoredCanceledFromFallback: false,
      };
    }
  }

  if (isSubtask) {
    const subtaskDefault = findDefaultSubtaskStatus(ctx, spaceId);
    return {
      statusId: subtaskDefault?.id ?? null,
      canceledFallback: !isCompleted && (prevGroup === "canceled" || wasCanceledFallback),
      restoredCanceledFromFallback: false,
    };
  }

  const defaultRow = ctx.conn.db
    .prepare(
      "SELECT id FROM statuses WHERE space_id = ? ORDER BY is_default DESC, position ASC, rowid ASC LIMIT 1",
    )
    .get(spaceId) as { id: string } | undefined;
  return {
    statusId: defaultRow?.id ?? null,
    canceledFallback: !isCompleted && (prevGroup === "canceled" || wasCanceledFallback),
    restoredCanceledFromFallback: false,
  };
}

export function nextPositionInBucket(
  ctx: CoreContext,
  spaceId: string | null,
  statusId: string | null,
  excludeItemId?: string,
): string {
  const row = (
    excludeItemId
      ? ctx.conn.db
          .prepare(
            `SELECT position FROM items
             WHERE space_id IS ? AND status_id IS ? AND deleted_at IS NULL AND id != ?
             ORDER BY position DESC LIMIT 1`,
          )
          .get(spaceId, statusId, excludeItemId)
      : ctx.conn.db
          .prepare(
            `SELECT position FROM items
             WHERE space_id IS ? AND status_id IS ? AND deleted_at IS NULL
             ORDER BY position DESC LIMIT 1`,
          )
          .get(spaceId, statusId)
  ) as { position: string } | undefined;
  return generateOrderKeyBetween(row?.position ?? null, null);
}

export function nextSiblingPosition(
  ctx: CoreContext,
  parentId: string,
  excludeItemId?: string,
): string {
  const row = (
    excludeItemId
      ? ctx.conn.db
          .prepare(
            `SELECT sibling_position FROM items
             WHERE parent_id = ? AND deleted_at IS NULL AND sibling_position IS NOT NULL AND id != ?
             ORDER BY sibling_position DESC LIMIT 1`,
          )
          .get(parentId, excludeItemId)
      : ctx.conn.db
          .prepare(
            `SELECT sibling_position FROM items
             WHERE parent_id = ? AND deleted_at IS NULL AND sibling_position IS NOT NULL
             ORDER BY sibling_position DESC LIMIT 1`,
          )
          .get(parentId)
  ) as { sibling_position: string } | undefined;
  return generateOrderKeyBetween(row?.sibling_position ?? null, null);
}

function updateCycleTrackingMeta(
  meta: Record<string, unknown>,
  previousCycleId: string | null,
  nextCycleId: string | null,
  todayKey: string,
): Record<string, unknown> {
  if (
    previousCycleId === nextCycleId &&
    (nextCycleId === null || typeof meta.cycleAddedOn === "string")
  ) {
    return meta;
  }
  const history: string[] = [];
  if (Array.isArray(meta.cycleHistory)) {
    for (const entry of meta.cycleHistory) {
      if (typeof entry === "string" && entry.length > 0 && !history.includes(entry)) {
        history.push(entry);
      }
    }
  }
  if (previousCycleId && !history.includes(previousCycleId)) {
    history.push(previousCycleId);
  }
  if (nextCycleId) {
    if (!history.includes(nextCycleId)) {
      history.push(nextCycleId);
    }
    return {
      ...meta,
      cycleHistory: history,
      cycleAddedOn:
        previousCycleId === null && typeof meta.cycleAddedOn === "string"
          ? meta.cycleAddedOn
          : todayKey,
    };
  }
  const { cycleAddedOn: _omitAddedOn, ...rest } = meta;
  if (history.length > 0) {
    return { ...rest, cycleHistory: history };
  }
  return rest;
}

/**
 * Atomically creates an ordered multi-step plan of items and subtasks in one undoable batch.
 * Supports internal `blockedByKeys` references between items created in the same plan (in any
 * order, validated acyclic) while preserving exact plan display order via pre-allocated bucket
 * position keys.
 */
export function createItemsPlan(
  ctx: CoreContext,
  rawInput: CreateItemsPlanInput,
  options: MutationOptions = {},
): CreateItemsPlanResult {
  const input = CreateItemsPlanInputSchema.parse(rawInput);

  interface PlanNode {
    key: string;
    isSubtask: boolean;
    parentKey: string | null;
    existingParentId: string | null;
    spaceId: string | null;
    type?: ItemType;
    title: string;
    description?: string;
    statusId?: string | null;
    priority?: CreateItemInput["priority"];
    waitingOn?: CreateItemInput["waitingOn"];
    waitingNote?: CreateItemInput["waitingNote"];
    agentRef?: CreateItemInput["agentRef"];
    repeatRule?: CreateItemInput["repeatRule"];
    listId?: CreateItemInput["listId"];
    cycleId?: CreateItemInput["cycleId"];
    labelIds?: string[];
    blockedByIds?: string[];
    blockedByKeys: string[];
    scheduledFor?: string | null;
    startTime?: string | null;
    dueAt?: string | null;
    estimatedMinutes?: number | null;
    daySlot?: CreateItemInput["daySlot"];
    fields?: Record<string, unknown>;
    meta?: CreateItemInput["meta"];
    orderIndex: number;
  }

  return ctx.conn.transaction(() => {
    const nodes: PlanNode[] = [];
    const nodeByKey = new Map<string, PlanNode>();
    const subtaskKeysByParent = new Map<string, Set<string>>();

    for (const rawItem of input.items) {
      let existingParent: Item | null = null;
      if (rawItem.parentId) {
        existingParent = getItem(ctx, rawItem.parentId);
        if (!existingParent) {
          throw new B4WorkError("NOT_FOUND", `Parent item not found: ${rawItem.parentId}`);
        }
        if (rawItem.spaceId !== undefined && rawItem.spaceId !== existingParent.spaceId) {
          throw crossSpaceSubtaskError(ctx, existingParent.spaceId);
        }
      }
      let inferredListSpaceId: string | null | undefined;
      if (rawItem.listId) {
        const list = ctx.getList(rawItem.listId);
        if (!list) throw new B4WorkError("NOT_FOUND", `List not found: ${rawItem.listId}`);
        inferredListSpaceId = list.spaceId;
      }
      const explicitSpaceId =
        typeof rawItem.spaceId === "string" && rawItem.spaceId.trim().length > 0
          ? rawItem.spaceId
          : null;
      let spaceId: string;
      let listId = rawItem.listId;
      if (existingParent) {
        spaceId = existingParent.spaceId;
        if (listId === undefined) listId = existingParent.listId;
      } else if (explicitSpaceId !== null) {
        spaceId = explicitSpaceId;
      } else if (inferredListSpaceId) {
        spaceId = inferredListSpaceId;
      } else {
        const candidateSpaceId = peekDefaultSpaceId(ctx);
        if (options.actor?.type === "agent" && !options.humanApproved) {
          assertAgentsAllowedForUntargetedAgent(ctx, candidateSpaceId);
          assertSpaceNotArchivedForAgent(ctx, candidateSpaceId, options);
        }
        const isUntargetedIntake =
          (rawItem.scheduledFor === undefined || rawItem.scheduledFor === null) &&
          rawItem.waitingOn !== "date";
        const target = isUntargetedIntake ? ensureInboxList(ctx) : ensureDefaultList(ctx);
        spaceId = target.space.id;
        listId = target.list.id;
      }

      const parentNode: PlanNode = {
        key: rawItem.key,
        isSubtask: Boolean(rawItem.parentId),
        parentKey: null,
        existingParentId: rawItem.parentId ?? null,
        spaceId,
        type: rawItem.type,
        title: rawItem.title,
        description: rawItem.description,
        statusId: rawItem.statusId,
        priority: rawItem.priority,
        waitingOn: rawItem.waitingOn,
        waitingNote: rawItem.waitingNote,
        agentRef: rawItem.agentRef,
        repeatRule: rawItem.repeatRule,
        listId,
        cycleId: rawItem.cycleId,
        labelIds: rawItem.labelIds,
        blockedByIds: rawItem.blockedByIds,
        blockedByKeys: rawItem.blockedByKeys ?? [],
        scheduledFor: rawItem.scheduledFor,
        startTime: rawItem.startTime,
        dueAt: rawItem.dueAt,
        estimatedMinutes: rawItem.estimatedMinutes,
        daySlot: rawItem.daySlot,
        fields: rawItem.fields,
        meta: rawItem.meta,
        orderIndex: nodes.length,
      };
      nodes.push(parentNode);
      nodeByKey.set(parentNode.key, parentNode);

      const childKeys = new Set<string>();
      subtaskKeysByParent.set(parentNode.key, childKeys);
      for (const rawSub of rawItem.subtasks ?? []) {
        childKeys.add(rawSub.key);
        const subNode: PlanNode = {
          key: rawSub.key,
          isSubtask: true,
          parentKey: parentNode.key,
          existingParentId: null,
          spaceId,
          title: rawSub.title,
          description: rawSub.description,
          statusId: rawSub.statusId,
          priority: rawSub.priority,
          waitingOn: rawSub.waitingOn,
          waitingNote: rawSub.waitingNote,
          agentRef: rawSub.agentRef,
          repeatRule: rawSub.repeatRule,
          listId: rawSub.listId,
          cycleId: rawSub.cycleId,
          labelIds: rawSub.labelIds,
          blockedByIds: rawSub.blockedByIds,
          blockedByKeys: rawSub.blockedByKeys ?? [],
          scheduledFor: rawSub.scheduledFor,
          startTime: rawSub.startTime,
          dueAt: rawSub.dueAt,
          estimatedMinutes: rawSub.estimatedMinutes,
          daySlot: rawSub.daySlot,
          fields: rawSub.fields,
          meta: rawSub.meta,
          orderIndex: nodes.length,
        };
        nodes.push(subNode);
        nodeByKey.set(subNode.key, subNode);
      }
    }

    // Validate agent Space access, blocker key existence, self/subtask loops, and cycle freedom
    for (const node of nodes) {
      if (options.actor?.type === "agent" && !options.humanApproved) {
        ctx.assertAgentsAllowedForAgent(node.spaceId);
        if (node.blockedByIds) {
          for (const bid of node.blockedByIds) {
            const blocker = getItem(ctx, bid);
            if (blocker) ctx.assertAgentsAllowedForAgent(blocker.spaceId);
          }
        }
      }
      if (node.spaceId !== null && !ctx.getSpace(node.spaceId)) {
        throw new B4WorkError("NOT_FOUND", `Space not found: ${node.spaceId}`);
      }
      const ownSubtasks = subtaskKeysByParent.get(node.key);
      for (const depKey of node.blockedByKeys) {
        if (depKey === node.key) {
          throw new B4WorkError("VALIDATION", `"${node.title}" can't block itself.`);
        }
        if (!nodeByKey.has(depKey)) {
          throw new B4WorkError(
            "VALIDATION",
            `Item "${node.title}": there is no item with key "${depKey}" in this plan.`,
          );
        }
        if (ownSubtasks?.has(depKey)) {
          throw new B4WorkError(
            "VALIDATION",
            `"${node.title}" can't be blocked by its own subtask.`,
          );
        }
      }
    }

    // Topological sort respecting both parent -> child and blocker -> blocked dependencies
    const inDegree = new Map<string, number>();
    const dependents = new Map<string, string[]>();
    for (const node of nodes) {
      const deps = new Set<string>(node.blockedByKeys);
      if (node.parentKey) deps.add(node.parentKey);
      inDegree.set(node.key, deps.size);
      for (const dep of deps) {
        const list = dependents.get(dep) ?? [];
        list.push(node.key);
        dependents.set(dep, list);
      }
    }

    const ready: PlanNode[] = nodes.filter((n) => (inDegree.get(n.key) ?? 0) === 0);
    const topoOrder: PlanNode[] = [];
    while (ready.length > 0) {
      // Keep deterministic plan order among currently ready nodes
      ready.sort((a, b) => a.orderIndex - b.orderIndex);
      const next = ready.shift();
      if (!next) break;
      topoOrder.push(next);
      for (const depKey of dependents.get(next.key) ?? []) {
        const remaining = (inDegree.get(depKey) ?? 1) - 1;
        inDegree.set(depKey, remaining);
        if (remaining === 0) {
          const target = nodeByKey.get(depKey);
          if (target) ready.push(target);
        }
      }
    }
    if (topoOrder.length !== nodes.length) {
      throw new B4WorkError(
        "VALIDATION",
        "That would make items in this plan block each other in a loop.",
      );
    }

    // Pre-allocate positions in exact plan order per (spaceId, resolvedStatusId) bucket
    const nodesByBucket = new Map<
      string,
      { spaceId: string | null; statusId: string | null; list: PlanNode[] }
    >();
    for (const node of nodes) {
      const { statusId } = resolveStatusForSpace(
        ctx,
        node.spaceId,
        node.statusId ?? null,
        null,
        false,
        false,
        node.isSubtask,
      );
      const bucketKey = `${node.spaceId ?? ""}::${statusId ?? ""}`;
      let bucket = nodesByBucket.get(bucketKey);
      if (!bucket) {
        bucket = { spaceId: node.spaceId, statusId, list: [] };
        nodesByBucket.set(bucketKey, bucket);
      }
      bucket.list.push(node);
    }

    const positionByKey = new Map<string, string>();
    for (const bucket of nodesByBucket.values()) {
      const row = ctx.conn.db
        .prepare(
          `SELECT position FROM items
           WHERE space_id IS ? AND status_id IS ? AND deleted_at IS NULL
           ORDER BY position DESC LIMIT 1`,
        )
        .get(bucket.spaceId, bucket.statusId) as { position: string } | undefined;
      const keys = generateOrderKeysBetween(row?.position ?? null, null, bucket.list.length);
      for (let i = 0; i < bucket.list.length; i += 1) {
        const node = bucket.list[i];
        const pos = keys[i];
        if (node && pos) positionByKey.set(node.key, pos);
      }
    }

    // Pre-allocate siblingPosition keys in exact plan order per parent so subtasks keep plan order
    const subtasksByParent = new Map<
      string,
      { existingParentId: string | null; list: PlanNode[] }
    >();
    for (const node of nodes) {
      if (!node.isSubtask) continue;
      const groupKey = node.parentKey
        ? `key:${node.parentKey}`
        : `id:${node.existingParentId ?? ""}`;
      let group = subtasksByParent.get(groupKey);
      if (!group) {
        group = { existingParentId: node.parentKey ? null : node.existingParentId, list: [] };
        subtasksByParent.set(groupKey, group);
      }
      group.list.push(node);
    }
    const siblingPositionByKey = new Map<string, string>();
    for (const group of subtasksByParent.values()) {
      const lastRow = group.existingParentId
        ? (ctx.conn.db
            .prepare(
              `SELECT sibling_position FROM items
               WHERE parent_id = ? AND deleted_at IS NULL AND sibling_position IS NOT NULL
               ORDER BY sibling_position DESC LIMIT 1`,
            )
            .get(group.existingParentId) as { sibling_position: string } | undefined)
        : undefined;
      const keys = generateOrderKeysBetween(
        lastRow?.sibling_position ?? null,
        null,
        group.list.length,
      );
      for (let i = 0; i < group.list.length; i += 1) {
        const node = group.list[i];
        const pos = keys[i];
        if (node && pos) siblingPositionByKey.set(node.key, pos);
      }
    }

    const batchId = options.batchId ?? randomUUID();
    const batchOpts: MutationOptions = { ...options, batchId };
    const createdByKey = new Map<string, Item>();

    for (const node of topoOrder) {
      const parentId = node.parentKey
        ? (createdByKey.get(node.parentKey)?.id ?? null)
        : node.existingParentId;
      const resolvedBlockedByIds = Array.from(
        new Set([
          ...(node.blockedByIds ?? []),
          ...node.blockedByKeys
            .map((k) => createdByKey.get(k)?.id)
            .filter((v): v is string => Boolean(v)),
        ]),
      );

      const created = createItem(
        ctx,
        {
          spaceId: node.spaceId,
          type: node.type,
          title: node.title,
          description: node.description,
          statusId: node.statusId,
          priority: node.priority,
          waitingOn: node.waitingOn,
          waitingNote: node.waitingNote,
          agentRef: node.agentRef,
          repeatRule: node.repeatRule,
          listId: node.listId,
          cycleId: node.cycleId,
          labelIds: node.labelIds,
          blockedByIds: resolvedBlockedByIds.length > 0 ? resolvedBlockedByIds : undefined,
          scheduledFor: node.scheduledFor,
          startTime: node.startTime,
          dueAt: node.dueAt,
          estimatedMinutes: node.estimatedMinutes,
          daySlot: node.daySlot,
          parentId,
          position: positionByKey.get(node.key),
          siblingPosition: siblingPositionByKey.get(node.key),
          fields: node.fields,
          meta: node.meta,
        },
        batchOpts,
      );
      createdByKey.set(node.key, created);
    }

    const items: Item[] = [];
    const subtasks: Item[] = [];
    const keyToId: Record<string, string> = {};
    for (const rawItem of input.items) {
      const created = createdByKey.get(rawItem.key);
      if (created) {
        items.push(created);
        keyToId[rawItem.key] = created.id;
      }
      for (const rawSub of rawItem.subtasks ?? []) {
        const createdSub = createdByKey.get(rawSub.key);
        if (createdSub) {
          subtasks.push(createdSub);
          keyToId[rawSub.key] = createdSub.id;
        }
      }
    }

    return {
      items,
      subtasks,
      totalCount: items.length + subtasks.length,
      batchId,
      createdByKey: keyToId,
    };
  });
}

import {
  ArchiveDoneItemsInputSchema,
  AskHumanInputSchema,
  BulkDeleteItemsInputSchema,
  BulkUpdateItemsInputSchema,
  type CommandDescriptor,
  type CommandOwner,
  CompleteFocusSessionInputSchema,
  CompleteOnboardingInputSchema,
  CreateCycleInputSchema,
  CreateFieldDefinitionInputSchema,
  CreateHabitInputSchema,
  CreateItemCommentInputSchema,
  CreateItemInputSchema,
  type CreateItemsPlanInput,
  CreateItemsPlanInputSchema,
  CreateLabelInputSchema,
  CreateListInputSchema,
  CreatePageInputSchema,
  type CreateSpaceInput,
  CreateSpaceInputSchema,
  CreateSpaceItemTemplateInputSchema,
  CreateStandingOrderInputSchema,
  CreateStatusInputSchema,
  CreateUserPageTemplateInputSchema,
  DateKeySchema,
  DeleteItemCommentInputSchema,
  DeleteListInputSchema,
  DeleteSpaceItemTemplateInputSchema,
  DuplicateItemInputSchema,
  ExtendFocusSessionInputSchema,
  FinishAgentWorkInputSchema,
  FinishCycleInputSchema,
  HandoffToAgentInputSchema,
  InstantiateItemTemplateInputSchema,
  LogHabitInputSchema,
  LogManualFocusSessionInputSchema,
  MAX_SPACE_ITEM_TEMPLATES,
  ModuleIdSchema,
  normalizeLabelName,
  PresetIdSchema,
  ReorderHabitsInputSchema,
  ReorderItemsInputSchema,
  ReorderListsInputSchema,
  ReorderSpacesInputSchema,
  ReplyToItemInputSchema,
  RestoreTrashInputSchema,
  RolloverItemInputSchema,
  SetHabitsBreakInputSchema,
  SetModuleConfigInputSchema,
  SkipOccurrenceInputSchema,
  StartAgentWorkInputSchema,
  StartFocusSessionInputSchema,
  TodayReorderItemsInputSchema,
  UpdateCycleInputSchema,
  UpdateFieldDefinitionInputSchema,
  UpdateFirstStepsInputSchema,
  UpdateFocusSessionInputSchema,
  UpdateHabitInputSchema,
  UpdateItemCommentInputSchema,
  UpdateItemInputSchema,
  UpdateLabelInputSchema,
  UpdateListInputSchema,
  UpdatePageInputSchema,
  UpdateSpaceInputSchema,
  UpdateSpaceItemTemplateInputSchema,
  UpdateStandingOrderInputSchema,
  UpdateStatusInputSchema,
  UpdateUserPageTemplateInputSchema,
  UpsertDailyLogInputSchema,
  validateItemLinkUrl,
  WelcomeBackClearInputSchema,
} from "@b4work/contracts";
import { isOpenGroup } from "@b4work/contracts/statuses";
import { z } from "zod";
import type { B4WorkCore, MutationOptions } from "./b4work.ts";
import type { CoreContext } from "./context.ts";
import { validateCustomFieldValuesForDefinitions } from "./customFields.ts";
import { B4WorkError } from "./errors.ts";
import { crossSpaceSubtaskError } from "./items.ts";
import { assertSpaceNotArchivedForAgent } from "./spaces.ts";
import { applyTargetedTextEdit, assertValidTargetedEditPatch } from "./textEdit.ts";

export interface CommandDefinition<TInput = unknown, TOutput = unknown> {
  id: string;
  owner: CommandOwner;
  title: string;
  description: string;
  mutation: boolean;
  undoable: boolean;
  skipOwnerModuleCheck?: boolean;
  inputSchema: z.ZodType<TInput>;
  resolveSpaceId?: (input: TInput, core: B4WorkCore) => string | null;
  validate?: (input: TInput, core: B4WorkCore) => void;
  execute: (core: B4WorkCore, input: TInput, options: MutationOptions) => TOutput;
}

function resolveBulkSpaceId(
  ids: readonly string[],
  core: B4WorkCore,
  explicitSpaceId?: string | null,
  patchSpaceId?: string | null,
): string | null {
  const uniqueIds = Array.from(new Set(ids));
  if (patchSpaceId !== undefined && patchSpaceId !== null && !core.getSpace(patchSpaceId)) {
    throw new B4WorkError("NOT_FOUND", `Space not found: ${patchSpaceId}`);
  }
  const touchedSpaces = new Set<string | null>();
  for (const id of uniqueIds) {
    const item = core.getItem(id);
    if (!item) {
      throw new B4WorkError("NOT_FOUND", `Item not found: ${id}`);
    }
    if (explicitSpaceId !== undefined && item.spaceId !== explicitSpaceId) {
      throw new B4WorkError(
        "VALIDATION",
        `Item "${item.title}" does not belong to Space "${explicitSpaceId ?? "none"}"`,
      );
    }
    touchedSpaces.add(item.spaceId);
  }
  if (patchSpaceId !== undefined) {
    touchedSpaces.add(patchSpaceId);
  }
  if (touchedSpaces.size === 1) {
    return Array.from(touchedSpaces)[0] ?? null;
  }
  return null;
}

function defineCommand<TInput, TOutput>(
  def: CommandDefinition<TInput, TOutput>,
): CommandDefinition<unknown, unknown> {
  return def as CommandDefinition<unknown, unknown>;
}

function validateCreateSpaceSetup(input: CreateSpaceInput, core: B4WorkCore): void {
  if (input.statuses !== undefined) {
    const seenStatusNames = new Set<string>();
    let defaultCount = 0;
    for (const spec of input.statuses) {
      const norm = spec.name.trim().toLowerCase();
      if (seenStatusNames.has(norm)) {
        throw new B4WorkError("VALIDATION", `Duplicate status name "${spec.name.trim()}"`);
      }
      seenStatusNames.add(norm);
      if (spec.isDefault) {
        defaultCount += 1;
        if (!isOpenGroup(spec.group)) {
          throw new B4WorkError(
            "VALIDATION",
            "New items must start in an open status (backlog, todo, or in_progress).",
          );
        }
      }
    }
    if (defaultCount > 1) {
      throw new B4WorkError("VALIDATION", "Only one status can be the default for new items.");
    }
    if (!input.statuses.some((s) => isOpenGroup(s.group))) {
      throw new B4WorkError(
        "VALIDATION",
        "A Space needs at least one open status (backlog, todo, or in_progress).",
      );
    }
  }

  const newLabelNorms = new Set<string>();
  for (const lbl of input.labels ?? []) {
    const norm = normalizeLabelName(lbl.name);
    if (newLabelNorms.has(norm)) {
      throw new B4WorkError("VALIDATION", `Duplicate label name "${lbl.name.trim()}"`);
    }
    newLabelNorms.add(norm);
  }

  if (input.fields && input.fields.length > 0) {
    const fieldsMod = core.listEffectiveModules().find((m) => m.manifest.id === "custom_fields");
    if (!fieldsMod || fieldsMod.globalMode === "disabled") {
      core.assertModuleEnabled("custom_fields", null);
    }
    const seenFields = new Set<string>();
    for (const f of input.fields) {
      const norm = f.label.trim().toLowerCase();
      if (seenFields.has(norm)) {
        throw new B4WorkError("VALIDATION", `Duplicate field name "${f.label.trim()}"`);
      }
      seenFields.add(norm);
    }
  }

  if (input.templates && input.templates.length > 0) {
    if (input.templates.length > MAX_SPACE_ITEM_TEMPLATES) {
      throw new B4WorkError(
        "VALIDATION",
        `A Space can have at most ${MAX_SPACE_ITEM_TEMPLATES} item templates`,
      );
    }
    const globalLabelNorms = new Set(
      core.listLabels({ spaceId: null }).map((l) => normalizeLabelName(l.name)),
    );
    const seenTemplates = new Set<string>();
    for (const tpl of input.templates) {
      const normName = tpl.name.trim().toLowerCase();
      if (seenTemplates.has(normName)) {
        throw new B4WorkError("VALIDATION", `Duplicate template name "${tpl.name.trim()}"`);
      }
      seenTemplates.add(normName);
      for (const rawName of tpl.labelNames ?? []) {
        const norm = normalizeLabelName(rawName);
        if (!newLabelNorms.has(norm) && !globalLabelNorms.has(norm)) {
          throw new B4WorkError(
            "VALIDATION",
            `Template "${tpl.name}": there is no label called "${rawName}"`,
          );
        }
      }
    }
  }
}

function validateItemsPlanCommand(input: CreateItemsPlanInput, core: B4WorkCore): void {
  const allKeys = new Set<string>();
  const subtaskKeysByParent = new Map<string, Set<string>>();
  const depsByKey = new Map<string, Set<string>>();

  const checkEntry = (
    entry: {
      key: string;
      title: string;
      listId?: string | null;
      cycleId?: string | null;
      labelIds?: string[];
      blockedByIds?: string[];
      blockedByKeys?: string[];
      fields?: Record<string, unknown>;
    },
    spaceId: string | null,
    parentKey: string | null,
  ) => {
    allKeys.add(entry.key);
    const deps = new Set<string>(entry.blockedByKeys ?? []);
    if (parentKey) deps.add(parentKey);
    depsByKey.set(entry.key, deps);

    if (spaceId !== null && !core.getSpace(spaceId)) {
      throw new B4WorkError("NOT_FOUND", `Space not found: ${spaceId}`);
    }
    if (entry.fields !== undefined) {
      validateCustomFieldValuesForDefinitions(
        spaceId !== null ? core.listFieldDefinitions(spaceId) : [],
        entry.fields,
        { omitNulls: true },
      );
    }
    if (entry.listId) {
      const list = core.getList(entry.listId);
      if (!list) throw new B4WorkError("NOT_FOUND", `List not found: ${entry.listId}`);
      if (spaceId === null || list.spaceId !== spaceId) {
        throw new B4WorkError("VALIDATION", "Choose a list from the same Space as this item.");
      }
    }
    if (entry.cycleId) {
      core.assertModuleEnabled("cycles", spaceId);
      const cyc = core.getCycle(entry.cycleId);
      if (!cyc) throw new B4WorkError("NOT_FOUND", `Cycle not found: ${entry.cycleId}`);
      if (spaceId === null || cyc.spaceId !== spaceId) {
        throw new B4WorkError("VALIDATION", "Choose a cycle from the same Space as this item.");
      }
    }
    for (const lid of new Set(entry.labelIds ?? [])) {
      const lbl = core.getLabel(lid);
      if (!lbl) throw new B4WorkError("NOT_FOUND", `Label not found: ${lid}`);
      if (lbl.spaceId !== null && lbl.spaceId !== spaceId) {
        throw new B4WorkError(
          "VALIDATION",
          `Label "${lbl.name}" does not belong to the target Space`,
        );
      }
    }
    for (const bid of new Set(entry.blockedByIds ?? [])) {
      const blocker = core.getItem(bid);
      if (!blocker) throw new B4WorkError("NOT_FOUND", `Blocker item not found: ${bid}`);
      if (blocker.archivedAt !== null) {
        throw new B4WorkError(
          "VALIDATION",
          "An archived item can't be a blocker. Restore it from the archive first.",
        );
      }
    }
  };

  for (const item of input.items) {
    let existingParentSpaceId: string | null | undefined;
    if (item.parentId) {
      const parent = core.getItem(item.parentId);
      if (!parent) throw new B4WorkError("NOT_FOUND", `Parent item not found: ${item.parentId}`);
      if (item.spaceId !== undefined && item.spaceId !== parent.spaceId) {
        throw crossSpaceSubtaskError(core, parent.spaceId);
      }
      existingParentSpaceId = parent.spaceId;
    }
    let inferredListSpaceId: string | null | undefined;
    if (item.listId) {
      const list = core.getList(item.listId);
      if (!list) throw new B4WorkError("NOT_FOUND", `List not found: ${item.listId}`);
      inferredListSpaceId = list.spaceId;
    }
    const spaceId =
      item.spaceId !== undefined
        ? item.spaceId
        : existingParentSpaceId !== undefined
          ? existingParentSpaceId
          : (inferredListSpaceId ?? null);
    checkEntry(item, spaceId, null);
    const childSet = new Set<string>();
    subtaskKeysByParent.set(item.key, childSet);
    for (const sub of item.subtasks ?? []) {
      childSet.add(sub.key);
      checkEntry(sub, spaceId, item.key);
    }
  }

  for (const item of input.items) {
    const checkBlockers = (entry: { key: string; title: string; blockedByKeys?: string[] }) => {
      const ownSubs = subtaskKeysByParent.get(entry.key);
      for (const depKey of entry.blockedByKeys ?? []) {
        if (depKey === entry.key) {
          throw new B4WorkError("VALIDATION", `"${entry.title}" can't block itself.`);
        }
        if (!allKeys.has(depKey)) {
          throw new B4WorkError(
            "VALIDATION",
            `Item "${entry.title}": there is no item with key "${depKey}" in this plan.`,
          );
        }
        if (ownSubs?.has(depKey)) {
          throw new B4WorkError(
            "VALIDATION",
            `"${entry.title}" can't be blocked by its own subtask.`,
          );
        }
      }
    };
    checkBlockers(item);
    for (const sub of item.subtasks ?? []) checkBlockers(sub);
  }

  // Kahn's topological cycle check across combined parent + blocker edges
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const [key, deps] of depsByKey) {
    inDegree.set(key, deps.size);
    for (const dep of deps) {
      const list = dependents.get(dep) ?? [];
      list.push(key);
      dependents.set(dep, list);
    }
  }
  const queue: string[] = [];
  for (const [key, deg] of inDegree) {
    if (deg === 0) queue.push(key);
  }
  let visited = 0;
  while (queue.length > 0) {
    const curr = queue.shift();
    if (!curr) break;
    visited += 1;
    for (const next of dependents.get(curr) ?? []) {
      const deg = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, deg);
      if (deg === 0) queue.push(next);
    }
  }
  if (visited !== allKeys.size) {
    throw new B4WorkError(
      "VALIDATION",
      "That would make items in this plan block each other in a loop.",
    );
  }
}

const IdInputSchema = z.object({ id: z.string().min(1) });

const COMMAND_DEFINITIONS: readonly CommandDefinition[] = [
  // Core Commands (always available regardless of module toggles)
  defineCommand({
    id: "spaces.create",
    owner: "core",
    title: "Create Space",
    description: "Create a new Space, from a template if there is one that fits",
    mutation: true,
    undoable: true,
    inputSchema: CreateSpaceInputSchema,
    validate: (input, core) => validateCreateSpaceSetup(input, core),
    execute: (core, input, options) => core.createSpace(input, options),
  }),
  defineCommand({
    id: "spaces.update",
    owner: "core",
    title: "Update Space",
    description: "Update a Space's name, description, repo path, archive state, or settings",
    mutation: true,
    undoable: true,
    inputSchema: UpdateSpaceInputSchema.extend({ id: z.string().min(1) }),
    resolveSpaceId: (input) => input.id,
    execute: (core, { id, ...patch }, options) => core.updateSpace(id, patch, options),
  }),
  defineCommand({
    id: "spaces.reorder",
    owner: "core",
    title: "Reorder Spaces",
    description: "Reorder Spaces in the sidebar and Space pickers",
    mutation: true,
    undoable: true,
    inputSchema: ReorderSpacesInputSchema,
    execute: (core, input, options) => ({ spaces: core.reorderSpaces(input, options) }),
  }),
  defineCommand({
    id: "spaces.delete",
    owner: "core",
    title: "Delete Space",
    description: "Soft-delete a Space without dropping its items into Intake",
    mutation: true,
    undoable: true,
    inputSchema: IdInputSchema,
    resolveSpaceId: (input) => input.id,
    execute: (core, { id }, options) => {
      core.deleteSpace(id, options);
      return { deleted: true };
    },
  }),
  defineCommand({
    id: "lists.create",
    owner: "core",
    title: "Create List",
    description: "Create a list inside a Space",
    mutation: true,
    undoable: true,
    inputSchema: CreateListInputSchema,
    resolveSpaceId: (input) => input.spaceId,
    execute: (core, input, options) => core.createList(input, options),
  }),
  defineCommand({
    id: "lists.update",
    owner: "core",
    title: "Update List",
    description: "Update a list's name, description, color, or archive state",
    mutation: true,
    undoable: true,
    inputSchema: UpdateListInputSchema.extend({ id: z.string().min(1) }),
    resolveSpaceId: (input, core) => core.getList(input.id)?.spaceId ?? null,
    execute: (core, { id, ...patch }, options) => core.updateList(id, patch, options),
  }),
  defineCommand({
    id: "lists.reorder",
    owner: "core",
    title: "Reorder Lists",
    description: "Reorder lists inside a Space",
    mutation: true,
    undoable: true,
    inputSchema: ReorderListsInputSchema,
    resolveSpaceId: (input) => input.spaceId,
    execute: (core, input, options) => ({ lists: core.reorderLists(input, options) }),
  }),
  defineCommand({
    id: "lists.delete",
    owner: "core",
    title: "Delete List",
    description: "Soft-delete a list and its items in one undoable batch",
    mutation: true,
    undoable: true,
    inputSchema: DeleteListInputSchema,
    resolveSpaceId: (input, core) => core.getList(input.id)?.spaceId ?? null,
    execute: (core, { id }, options) => core.deleteList(id, options),
  }),
  defineCommand({
    id: "labels.create",
    owner: "core",
    title: "Create Label",
    description: "Create a global or Space-scoped colored label",
    mutation: true,
    undoable: true,
    inputSchema: CreateLabelInputSchema,
    resolveSpaceId: (input) => input.spaceId ?? null,
    execute: (core, input, options) => core.createLabel(input, options),
  }),
  defineCommand({
    id: "labels.update",
    owner: "core",
    title: "Update Label",
    description: "Rename or recolor a label",
    mutation: true,
    undoable: true,
    inputSchema: UpdateLabelInputSchema.extend({ id: z.string().min(1) }),
    resolveSpaceId: (input, core) => core.getLabel(input.id)?.spaceId ?? null,
    execute: (core, { id, ...patch }, options) => core.updateLabel(id, patch, options),
  }),
  defineCommand({
    id: "labels.delete",
    owner: "core",
    title: "Delete Label",
    description: "Remove a label from active items and soft-delete it in one undoable batch",
    mutation: true,
    undoable: true,
    inputSchema: IdInputSchema,
    resolveSpaceId: (input, core) => core.getLabel(input.id)?.spaceId ?? null,
    execute: (core, { id }, options) => core.deleteLabel(id, options),
  }),
  defineCommand({
    id: "items.create",
    owner: "core",
    title: "Create Item",
    description: "Create a task, intake item, goal, or habit",
    mutation: true,
    undoable: true,
    inputSchema: CreateItemInputSchema,
    resolveSpaceId: (input, core) =>
      input.spaceId !== undefined
        ? input.spaceId
        : input.parentId
          ? (core.getItem(input.parentId)?.spaceId ?? null)
          : input.listId
            ? (core.getList(input.listId)?.spaceId ?? null)
            : null,
    validate: (input, core) => {
      let parentSpaceId: string | null | undefined;
      if (input.parentId) {
        const parent = core.getItem(input.parentId);
        if (parent) {
          parentSpaceId = parent.spaceId;
          if (input.spaceId !== undefined && input.spaceId !== parent.spaceId) {
            throw crossSpaceSubtaskError(core, parent.spaceId);
          }
        }
      }
      if (input.fields !== undefined) {
        const destSpaceId =
          input.spaceId !== undefined
            ? input.spaceId
            : parentSpaceId !== undefined
              ? parentSpaceId
              : input.listId
                ? (core.getList(input.listId)?.spaceId ?? null)
                : null;
        validateCustomFieldValuesForDefinitions(
          destSpaceId !== null ? core.listFieldDefinitions(destSpaceId) : [],
          input.fields,
          { omitNulls: true },
        );
      }
    },
    execute: (core, input, options) => core.createItem(input, options),
  }),
  defineCommand({
    id: "items.create_plan",
    owner: "core",
    title: "Create Plan of Items",
    description:
      "Atomically create an ordered list of related items, subtasks, dates, and dependencies in one undoable batch",
    mutation: true,
    undoable: true,
    inputSchema: CreateItemsPlanInputSchema,
    resolveSpaceId: (input, core) => {
      const touched = new Set<string | null>();
      for (const item of input.items) {
        const sid =
          item.spaceId !== undefined
            ? item.spaceId
            : item.parentId
              ? (core.getItem(item.parentId)?.spaceId ?? null)
              : item.listId
                ? (core.getList(item.listId)?.spaceId ?? null)
                : null;
        touched.add(sid);
      }
      return touched.size === 1 ? (Array.from(touched)[0] ?? null) : null;
    },
    validate: (input, core) => validateItemsPlanCommand(input, core),
    execute: (core, input, options) => core.createItemsPlan(input, options),
  }),
  defineCommand({
    id: "items.update",
    owner: "core",
    title: "Update Item",
    description: "Update an item's fields, status, schedule, or completion",
    mutation: true,
    undoable: true,
    inputSchema: UpdateItemInputSchema.extend({ id: z.string().min(1) }),
    resolveSpaceId: (input, core) =>
      input.spaceId !== undefined ? input.spaceId : (core.getItem(input.id)?.spaceId ?? null),
    validate: (input, core) => {
      const existing = core.getItem(input.id);
      const destSpaceId = input.spaceId !== undefined ? input.spaceId : (existing?.spaceId ?? null);
      if (input.parentId !== undefined && input.parentId !== null) {
        const parent = core.getItem(input.parentId);
        if (parent && destSpaceId !== parent.spaceId) {
          throw crossSpaceSubtaskError(core, parent.spaceId);
        }
      }
      const hasTargetedEdit = assertValidTargetedEditPatch(
        input,
        input.description !== undefined,
        "description",
      );
      if (hasTargetedEdit) {
        if (!existing) {
          throw new B4WorkError("NOT_FOUND", `Item not found: ${input.id}`);
        }
        applyTargetedTextEdit(existing.description, existing.title, input);
      }
      if (input.addLabelIds && input.addLabelIds.length > 0) {
        for (const lid of new Set(input.addLabelIds)) {
          const lbl = core.getLabel(lid);
          if (!lbl) throw new B4WorkError("NOT_FOUND", `Label not found: ${lid}`);
          if (lbl.spaceId !== null && lbl.spaceId !== destSpaceId) {
            throw new B4WorkError(
              "VALIDATION",
              `Label "${lbl.name}" does not belong to the target Space`,
            );
          }
        }
      }
      if (input.fields !== undefined) {
        validateCustomFieldValuesForDefinitions(
          destSpaceId !== null ? core.listFieldDefinitions(destSpaceId) : [],
          input.fields,
        );
      }
    },
    execute: (core, { id, ...patch }, options) => core.updateItem(id, patch, options),
  }),
  defineCommand({
    id: "items.delete",
    owner: "core",
    title: "Delete Item",
    description: "Soft-delete an item and its active subtasks in one undoable batch",
    mutation: true,
    undoable: true,
    inputSchema: IdInputSchema,
    resolveSpaceId: (input, core) => core.getItem(input.id)?.spaceId ?? null,
    execute: (core, { id }, options) => core.deleteItem(id, options),
  }),
  defineCommand({
    id: "items.bulk_update",
    owner: "core",
    title: "Bulk Update Items",
    description: "Update multiple items atomically in one undoable batch",
    mutation: true,
    undoable: true,
    inputSchema: BulkUpdateItemsInputSchema,
    resolveSpaceId: (input, core) =>
      resolveBulkSpaceId(input.ids, core, input.spaceId, input.patch.spaceId),
    validate: (input, core) => {
      const uniqueIds = Array.from(new Set(input.ids));
      if (input.patch.parentId !== undefined && input.patch.parentId !== null) {
        const parent = core.getItem(input.patch.parentId);
        if (!parent) {
          throw new B4WorkError("NOT_FOUND", `Parent item not found: ${input.patch.parentId}`);
        }
        for (const id of uniqueIds) {
          if (id === parent.id) {
            throw new B4WorkError("VALIDATION", "An item cannot be a subtask of itself");
          }
          const item = core.getItem(id);
          if (!item) throw new B4WorkError("NOT_FOUND", `Item not found: ${id}`);
          const destSpaceId =
            input.patch.spaceId !== undefined ? input.patch.spaceId : item.spaceId;
          if (destSpaceId !== parent.spaceId) {
            throw new B4WorkError(
              "VALIDATION",
              "A subtask must stay in the same Space as its parent.",
            );
          }
        }
      }
      if (input.patch.cycleId !== undefined && input.patch.cycleId !== null) {
        for (const id of uniqueIds) {
          const item = core.getItem(id);
          if (!item) throw new B4WorkError("NOT_FOUND", `Item not found: ${id}`);
          const destSpaceId =
            input.patch.spaceId !== undefined ? input.patch.spaceId : item.spaceId;
          core.assertModuleEnabled("cycles", destSpaceId);
        }
      }
      if (input.patch.addLabelIds && input.patch.addLabelIds.length > 0) {
        const labelsToAdd = Array.from(new Set(input.patch.addLabelIds)).map((lid) => {
          const lbl = core.getLabel(lid);
          if (!lbl) throw new B4WorkError("NOT_FOUND", `Label not found: ${lid}`);
          return lbl;
        });
        for (const id of uniqueIds) {
          const item = core.getItem(id);
          if (!item) throw new B4WorkError("NOT_FOUND", `Item not found: ${id}`);
          const destSpaceId =
            input.patch.spaceId !== undefined ? input.patch.spaceId : item.spaceId;
          for (const lbl of labelsToAdd) {
            if (lbl.spaceId !== null && lbl.spaceId !== destSpaceId) {
              throw new B4WorkError(
                "VALIDATION",
                `Label "${lbl.name}" belongs to a different Space and cannot be applied here`,
              );
            }
          }
        }
      }
    },
    execute: (core, input, options) => core.bulkUpdateItems(input, options),
  }),
  defineCommand({
    id: "items.bulk_delete",
    owner: "core",
    title: "Bulk Delete Items",
    description: "Soft-delete multiple items and their active subtasks in one undoable batch",
    mutation: true,
    undoable: true,
    inputSchema: BulkDeleteItemsInputSchema,
    resolveSpaceId: (input, core) => resolveBulkSpaceId(input.ids, core, input.spaceId),
    execute: (core, input, options) => core.bulkDeleteItems(input, options),
  }),
  defineCommand({
    id: "items.archive_done",
    owner: "core",
    title: "Archive finished items",
    description:
      "Archive finished items in a done status older than a chosen cutoff in one undoable batch",
    mutation: true,
    undoable: true,
    inputSchema: ArchiveDoneItemsInputSchema,
    resolveSpaceId: (input) => input.spaceId,
    execute: (core, input, options) => core.archiveDoneItems(input, options),
  }),
  defineCommand({
    id: "spaces.create_item_template",
    owner: "core",
    title: "Create Space Item Template",
    description: "Save a reusable item template with optional subtask checklist on a Space",
    mutation: true,
    undoable: true,
    inputSchema: CreateSpaceItemTemplateInputSchema,
    resolveSpaceId: (input) => input.spaceId,
    validate: (input, core) => {
      const space = core.getSpace(input.spaceId);
      if (!space) throw new B4WorkError("NOT_FOUND", `Space not found: ${input.spaceId}`);
      if (core.listSpaceItemTemplates(space.id).length >= MAX_SPACE_ITEM_TEMPLATES) {
        throw new B4WorkError(
          "VALIDATION",
          `A Space can have at most ${MAX_SPACE_ITEM_TEMPLATES} item templates`,
        );
      }
      for (const lid of new Set(input.labelIds ?? [])) {
        const lbl = core.getLabel(lid);
        if (!lbl) throw new B4WorkError("NOT_FOUND", `Label not found: ${lid}`);
        if (lbl.spaceId !== null && lbl.spaceId !== space.id) {
          throw new B4WorkError(
            "VALIDATION",
            `Label "${lbl.name}" belongs to a different Space and cannot be applied here`,
          );
        }
      }
    },
    execute: (core, input, options) => core.createSpaceItemTemplate(input, options),
  }),
  defineCommand({
    id: "spaces.update_item_template",
    owner: "core",
    title: "Update Space Item Template",
    description: "Modify an existing reusable item template on a Space",
    mutation: true,
    undoable: true,
    inputSchema: UpdateSpaceItemTemplateInputSchema,
    resolveSpaceId: (input) => input.spaceId,
    execute: (core, input, options) => core.updateSpaceItemTemplate(input, options),
  }),
  defineCommand({
    id: "spaces.delete_item_template",
    owner: "core",
    title: "Delete Space Item Template",
    description: "Remove a reusable item template from a Space",
    mutation: true,
    undoable: true,
    inputSchema: DeleteSpaceItemTemplateInputSchema,
    resolveSpaceId: (input) => input.spaceId,
    execute: (core, { spaceId, templateId }, options) =>
      core.deleteSpaceItemTemplate(spaceId, templateId, options),
  }),
  defineCommand({
    id: "items.instantiate_template",
    owner: "core",
    title: "Run Space Item Template",
    description: "Instantiate a Space item template and its subtask checklist atomically",
    mutation: true,
    undoable: true,
    inputSchema: InstantiateItemTemplateInputSchema,
    resolveSpaceId: (input) => input.spaceId,
    validate: (input, core) => {
      const space = core.getSpace(input.spaceId);
      if (!space) throw new B4WorkError("NOT_FOUND", `Space not found: ${input.spaceId}`);
      const templates = core.listSpaceItemTemplates(space.id);
      if (!templates.some((t) => t.id === input.templateId)) {
        throw new B4WorkError("NOT_FOUND", `Item template not found: ${input.templateId}`);
      }
      if (input.cycleId) {
        core.assertModuleEnabled("cycles", space.id);
      }
    },
    execute: (core, input, options) => core.instantiateItemTemplate(input, options),
  }),
  defineCommand({
    id: "items.duplicate",
    owner: "core",
    title: "Duplicate Item",
    description:
      "Atomically duplicate an item and up to 25 active subtasks under one undoable batch",
    mutation: true,
    undoable: true,
    inputSchema: DuplicateItemInputSchema,
    resolveSpaceId: (input, core) => core.getItem(input.id)?.spaceId ?? null,
    validate: (input, core) => {
      if (!core.getItem(input.id)) {
        throw new B4WorkError("NOT_FOUND", `Item not found: ${input.id}`);
      }
    },
    execute: (core, input, options) => core.duplicateItem(input, options),
  }),
  defineCommand({
    id: "items.skip_occurrence",
    owner: "core",
    title: "Skip Recurring Occurrence",
    description:
      "Advance a repeating item to its next scheduled occurrence without completing it or spawning a duplicate",
    mutation: true,
    undoable: true,
    inputSchema: SkipOccurrenceInputSchema,
    resolveSpaceId: (input, core) => core.getItem(input.id)?.spaceId ?? null,
    validate: (input, core) => core.assertCanSkipOccurrence(input.id),
    execute: (core, { id, expectedVersion }, options) =>
      core.skipRecurringOccurrence(id, { expectedVersion }, options),
  }),
  defineCommand({
    id: "modules.set",
    owner: "core",
    title: "Configure Module",
    description: "Set a global module mode or per-Space override",
    mutation: true,
    undoable: true,
    inputSchema: SetModuleConfigInputSchema.extend({ moduleId: ModuleIdSchema }),
    execute: (core, { moduleId, ...rest }, options) =>
      core.setModuleConfig(moduleId, rest, options),
  }),
  defineCommand({
    id: "presets.apply",
    owner: "core",
    title: "Apply Preset",
    description: "Apply an onboarding module preset",
    mutation: true,
    undoable: true,
    inputSchema: z.object({ presetId: PresetIdSchema }),
    execute: (core, { presetId }, options) => core.applyPreset(presetId, options),
  }),
  defineCommand({
    id: "onboarding.complete",
    owner: "core",
    title: "Complete Onboarding",
    description: "Apply starting preset and optionally add starter Spaces and the sample project",
    mutation: true,
    undoable: false,
    inputSchema: CompleteOnboardingInputSchema,
    execute: (core, input, options) => core.completeOnboarding(input, options),
  }),
  defineCommand({
    id: "onboarding.update_first_steps",
    owner: "core",
    title: "Update First Steps",
    description: "Show or hide the first steps on Today, or mark one that was opened",
    mutation: true,
    undoable: false,
    inputSchema: UpdateFirstStepsInputSchema,
    execute: (core, input, options) => core.updateFirstSteps(input, options),
  }),
  defineCommand({
    id: "sample.add",
    owner: "core",
    title: "Add Sample Project",
    description: "Add a project with example items, pages and habits to look around in",
    mutation: true,
    undoable: true,
    inputSchema: z.object({}),
    execute: (core, _input, options) => core.addSample(options),
  }),
  defineCommand({
    id: "sample.remove",
    owner: "core",
    title: "Remove Sample Project",
    description: "Remove the sample project and keep what the user added or changed",
    mutation: true,
    undoable: true,
    inputSchema: z.object({}),
    execute: (core, _input, options) => core.removeSample(options),
  }),
  defineCommand({
    id: "events.undo",
    owner: "core",
    title: "Undo Event",
    description: "Revert a change and what it brought along, or make it again after an undo",
    mutation: true,
    undoable: true,
    inputSchema: z.object({ eventId: z.string().min(1) }),
    execute: (core, { eventId }, options) => core.undoChange(eventId, options),
  }),
  defineCommand({
    id: "events.undo_batch",
    owner: "core",
    title: "Undo Agent Batch",
    description: "Revert undoable changes in a batch in reverse order, leaving newer edits intact",
    mutation: true,
    undoable: false,
    inputSchema: z.object({
      batchId: z.string().min(1),
      forceDeleteIds: z.array(z.string().min(1).max(64)).max(200).optional(),
    }),
    execute: (core, { batchId, forceDeleteIds }, options) => {
      if (options.actor?.type === "agent" && forceDeleteIds && forceDeleteIds.length > 0) {
        throw new B4WorkError("FORBIDDEN", "Agents may not force-delete user-edited items");
      }
      return core.undoBatch(batchId, { ...options, forceDeleteIds });
    },
  }),
  defineCommand({
    id: "events.redo_batch",
    owner: "core",
    title: "Redo Reverted Batch",
    description: "Re-apply every reverted change in a batch atomically in forward order",
    mutation: true,
    undoable: false,
    inputSchema: z.object({ batchId: z.string().min(1) }),
    execute: (core, { batchId }, options) => core.redoBatch(batchId, options),
  }),

  // Module-Owned Commands (enforced by server-side module gating!)
  defineCommand({
    id: "today.schedule_item",
    owner: "today",
    title: "Schedule for Today",
    description: "Assign an item to a calendar day (local YYYY-MM-DD)",
    mutation: true,
    undoable: true,
    inputSchema: z.object({ id: z.string().min(1), dateKey: DateKeySchema.nullable() }),
    resolveSpaceId: (input, core) => core.getItem(input.id)?.spaceId ?? null,
    execute: (core, { id, dateKey }, options) =>
      core.updateItem(id, { scheduledFor: dateKey }, options),
  }),
  defineCommand({
    id: "today.rollover",
    owner: "today",
    title: "Roll Over Unfinished Item",
    description: "Calmly move an earlier unfinished item to Today, Tomorrow, Later, or Drop",
    mutation: true,
    undoable: true,
    inputSchema: RolloverItemInputSchema,
    resolveSpaceId: (input, core) => core.getItem(input.id)?.spaceId ?? null,
    execute: (core, input, options) => core.rolloverItem(input, options),
  }),
  defineCommand({
    id: "today.welcome_back_clear",
    owner: "today",
    title: "Sort out what is left from earlier",
    description:
      "Moves all unfinished items from earlier days to today or to Later, or archives them",
    mutation: true,
    undoable: true,
    inputSchema: WelcomeBackClearInputSchema,
    execute: (core, input, options) => core.welcomeBackClear(input, options),
  }),
  defineCommand({
    id: "today.reorder_items",
    owner: "today",
    title: "Reorder Today Items",
    description: "Atomically reorder open items scheduled for Today (human-only)",
    mutation: true,
    undoable: false,
    inputSchema: TodayReorderItemsInputSchema,
    execute: (core, input, options) => core.reorderTodayItems(input, options),
  }),
  defineCommand({
    id: "habits.create",
    owner: "habits",
    title: "Create Habit",
    description: "Create a habit, with the days a week it should be done on",
    mutation: true,
    undoable: true,
    inputSchema: CreateHabitInputSchema,
    resolveSpaceId: (input) => input.spaceId ?? null,
    execute: (core, input, options) => core.createHabit(input, options),
  }),
  defineCommand({
    id: "habits.update",
    owner: "habits",
    title: "Update Habit",
    description: "Update a habit's title, goal, color, or Space",
    mutation: true,
    undoable: true,
    inputSchema: UpdateHabitInputSchema.extend({ id: z.string().min(1) }),
    resolveSpaceId: (input, core) =>
      input.spaceId !== undefined ? input.spaceId : (core.getHabit(input.id)?.spaceId ?? null),
    execute: (core, { id, ...patch }, options) => core.updateHabit(id, patch, options),
  }),
  defineCommand({
    id: "habits.delete",
    owner: "habits",
    title: "Delete Habit",
    description: "Soft-delete a habit (reversible via Event Log)",
    mutation: true,
    undoable: true,
    inputSchema: IdInputSchema,
    resolveSpaceId: (input, core) => core.getHabit(input.id)?.spaceId ?? null,
    execute: (core, { id }, options) => {
      core.deleteHabit(id, options);
      return { deleted: true };
    },
  }),
  defineCommand({
    id: "habits.log",
    owner: "habits",
    title: "Check Off Habit",
    description: "Check or uncheck a habit for a day, with an optional amount and note",
    mutation: true,
    undoable: true,
    inputSchema: LogHabitInputSchema,
    resolveSpaceId: (input, core) => core.getHabit(input.habitId)?.spaceId ?? null,
    execute: (core, input, options) => core.logHabit(input, options),
  }),
  defineCommand({
    id: "habits.reorder",
    owner: "habits",
    title: "Reorder Habits",
    description: "Put habits into a custom order (human-only)",
    mutation: true,
    undoable: true,
    inputSchema: ReorderHabitsInputSchema,
    resolveSpaceId: (input, core) =>
      input.spaceId !== undefined
        ? input.spaceId
        : (input.ids.map((id) => core.getHabit(id)?.spaceId).find((sid) => sid !== undefined) ??
          null),
    execute: (core, input, options) => core.reorderHabits(input, options),
  }),
  defineCommand({
    id: "habits.set_break",
    owner: "habits",
    title: "Take or End a Habit Break",
    description: "Pause or resume one or all habits for a break/holiday (human-only)",
    mutation: true,
    undoable: true,
    inputSchema: SetHabitsBreakInputSchema,
    resolveSpaceId: (input, core) =>
      input.spaceId !== undefined
        ? input.spaceId
        : (input.habitIds
            ?.map((id) => core.getHabit(id)?.spaceId)
            .find((sid) => sid !== undefined) ?? null),
    execute: (core, input, options) => core.setHabitsBreak(input, options),
  }),
  defineCommand({
    id: "intake.capture",
    owner: "intake",
    title: "Capture to Intake",
    description: "Quickly capture an untriaged item into the configured Inbox list",
    mutation: true,
    undoable: true,
    inputSchema: z.object({
      title: z.string().trim().min(1).max(240),
      description: z.string().optional(),
    }),
    resolveSpaceId: (_input, core) => core.getInboxList()?.space.id ?? null,
    execute: (core, input, options) =>
      core.createItem({ title: input.title, description: input.description }, options),
  }),
  defineCommand({
    id: "intake.triage",
    owner: "intake",
    title: "Triage Intake Item",
    description: "Move an intake item into a target Space (auto-promotes to task)",
    mutation: true,
    undoable: true,
    inputSchema: z.object({
      id: z.string().min(1),
      spaceId: z.string().min(1),
      statusId: z.string().nullable().optional(),
    }),
    resolveSpaceId: (input) => input.spaceId,
    validate: (input, core) => {
      const existing = core.getItem(input.id);
      if (!existing) {
        throw new B4WorkError("NOT_FOUND", `Item not found: ${input.id}`);
      }
      if (!core.isItemInIntake(existing)) {
        throw new B4WorkError(
          "VALIDATION",
          `"${existing.title}" is not in Intake and can't be triaged with intake.triage.`,
        );
      }
      if (!core.getSpace(input.spaceId)) {
        throw new B4WorkError("NOT_FOUND", `Space not found: ${input.spaceId}`);
      }
    },
    execute: (core, { id, spaceId, statusId }, options) =>
      core.updateItem(id, { spaceId, statusId: statusId ?? undefined }, options),
  }),
  defineCommand({
    id: "board.reorder_items",
    owner: "board",
    title: "Reorder Board Items",
    description: "Batch-reorder items across Kanban columns using fractional positions",
    mutation: true,
    undoable: true,
    inputSchema: ReorderItemsInputSchema,
    resolveSpaceId: (input, core) =>
      resolveBulkSpaceId(
        input.moves.map((move) => move.id),
        core,
        input.spaceId,
      ),
    execute: (core, input, options) => core.reorderItems(input, options),
  }),
  defineCommand({
    id: "items.reorder_subtasks",
    owner: "core",
    title: "Reorder Subtasks",
    description: "Batch-reorder subtasks within their parent checklist using sibling positions",
    mutation: true,
    undoable: true,
    inputSchema: ReorderItemsInputSchema,
    resolveSpaceId: (input, core) =>
      resolveBulkSpaceId(
        input.moves.map((move) => move.id),
        core,
        input.spaceId,
      ),
    execute: (core, input, options) => core.reorderItems(input, options),
  }),
  defineCommand({
    id: "statuses.create",
    owner: "core",
    title: "Create Status",
    description: "Add a status to a Space",
    mutation: true,
    undoable: true,
    inputSchema: CreateStatusInputSchema,
    resolveSpaceId: (input) => input.spaceId,
    validate: (input, core) => {
      if (!core.getSpace(input.spaceId)) {
        throw new B4WorkError("NOT_FOUND", `Space not found: ${input.spaceId}`);
      }
      if (input.isDefault && !isOpenGroup(input.group)) {
        throw new B4WorkError(
          "VALIDATION",
          "New items must start in an open status (backlog, todo, or in_progress).",
        );
      }
    },
    execute: (core, input, options) => core.createStatus(input, options),
  }),
  defineCommand({
    id: "statuses.update",
    owner: "core",
    title: "Update Status",
    description: "Rename, recolor, or regroup a Space status",
    mutation: true,
    undoable: true,
    inputSchema: UpdateStatusInputSchema.extend({ id: z.string().min(1) }),
    resolveSpaceId: (input, core) => core.getStatus(input.id)?.spaceId ?? null,
    validate: (input, core) => {
      const existing = core.getStatus(input.id);
      if (!existing) throw new B4WorkError("NOT_FOUND", `Status not found: ${input.id}`);
      if (existing.isDefault && input.isDefault === false) {
        throw new B4WorkError(
          "VALIDATION",
          `New items start with "${existing.name}". Choose another open status for that first.`,
        );
      }
      const nextGroup = input.group ?? existing.group;
      if ((input.isDefault || existing.isDefault) && !isOpenGroup(nextGroup)) {
        throw new B4WorkError(
          "VALIDATION",
          `New items start with "${existing.name}". Choose another open status for that first.`,
        );
      }
    },
    execute: (core, { id, ...patch }, options) => core.updateStatus(id, patch, options),
  }),
  defineCommand({
    id: "statuses.delete",
    owner: "core",
    title: "Delete Status",
    description: "Remove a status and safely reassign its items to a fallback status",
    mutation: true,
    undoable: true,
    inputSchema: z.object({
      id: z.string().min(1),
      fallbackStatusId: z.string().nullable().optional(),
    }),
    resolveSpaceId: (input, core) => core.getStatus(input.id)?.spaceId ?? null,
    validate: (input, core) => {
      const existing = core.getStatus(input.id);
      if (!existing) throw new B4WorkError("NOT_FOUND", `Status not found: ${input.id}`);
      const others = core
        .listStatuses(existing.spaceId)
        .filter((other) => other.id !== existing.id);
      if (!others.some((other) => isOpenGroup(other.group))) {
        throw new B4WorkError(
          "VALIDATION",
          `"${existing.name}" is the only open status. Add another one first.`,
        );
      }
      if (input.fallbackStatusId && !others.some((other) => other.id === input.fallbackStatusId)) {
        throw new B4WorkError(
          "VALIDATION",
          `The status "${input.fallbackStatusId}" isn't one of this Space's other statuses.`,
        );
      }
    },
    execute: (core, { id, fallbackStatusId }, options) =>
      core.deleteStatus(id, fallbackStatusId, options),
  }),
  defineCommand({
    id: "cycles.create",
    owner: "cycles",
    title: "Create Cycle",
    description: "Add a cycle to a Space: a stretch of time to finish something in",
    mutation: true,
    undoable: true,
    inputSchema: CreateCycleInputSchema,
    resolveSpaceId: (input) => input.spaceId,
    execute: (core, input, options) => core.createCycle(input, options),
  }),
  defineCommand({
    id: "cycles.update",
    owner: "cycles",
    title: "Update Cycle",
    description: "Change the name, the days or the description of a cycle",
    mutation: true,
    undoable: true,
    inputSchema: UpdateCycleInputSchema.extend({ id: z.string().min(1) }),
    resolveSpaceId: (input, core) => core.getCycle(input.id)?.spaceId ?? null,
    execute: (core, { id, ...patch }, options) => core.updateCycle(id, patch, options),
  }),
  defineCommand({
    id: "cycles.finish",
    owner: "cycles",
    title: "Finish Cycle",
    description: "End a cycle, and say what happens to the items in it that are still open",
    mutation: true,
    undoable: true,
    inputSchema: FinishCycleInputSchema.extend({ id: z.string().min(1) }),
    resolveSpaceId: (input, core) => core.getCycle(input.id)?.spaceId ?? null,
    execute: (core, { id, ...input }, options) => core.finishCycle(id, input, options),
  }),
  defineCommand({
    id: "cycles.delete",
    owner: "cycles",
    title: "Delete Cycle",
    description: "Delete a cycle. Its items stay in the Space.",
    mutation: true,
    undoable: true,
    inputSchema: IdInputSchema,
    resolveSpaceId: (input, core) => core.getCycle(input.id)?.spaceId ?? null,
    execute: (core, { id }, options) => core.deleteCycle(id, options),
  }),
  defineCommand({
    id: "fields.create_definition",
    owner: "custom_fields",
    title: "Create Custom Field",
    description: "Define a typed custom field on a Space",
    mutation: true,
    undoable: true,
    inputSchema: CreateFieldDefinitionInputSchema,
    resolveSpaceId: (input) => input.spaceId,
    execute: (core, input, options) => core.createFieldDefinition(input, options),
  }),
  defineCommand({
    id: "fields.update_definition",
    owner: "custom_fields",
    title: "Update Custom Field",
    description: "Update a Space custom field's label, options, or order",
    mutation: true,
    undoable: true,
    inputSchema: UpdateFieldDefinitionInputSchema.extend({ id: z.string().min(1) }),
    resolveSpaceId: (input, core) => core.getFieldDefinition(input.id)?.spaceId ?? null,
    execute: (core, { id, ...patch }, options) => core.updateFieldDefinition(id, patch, options),
  }),
  defineCommand({
    id: "fields.delete_definition",
    owner: "custom_fields",
    title: "Delete Custom Field",
    description: "Soft-delete a custom field definition from a Space",
    mutation: true,
    undoable: true,
    inputSchema: IdInputSchema,
    resolveSpaceId: (input, core) => core.getFieldDefinition(input.id)?.spaceId ?? null,
    execute: (core, { id }, options) => {
      core.deleteFieldDefinition(id, options);
      return { deleted: true };
    },
  }),
  defineCommand({
    id: "fields.set_values",
    owner: "custom_fields",
    title: "Set Custom Fields",
    description: "Merge custom field values onto an item (null deletes a key)",
    mutation: true,
    undoable: true,
    inputSchema: z.object({
      id: z.string().min(1),
      fields: z.record(z.string(), z.unknown()),
      expectedVersion: z.number().int().positive().optional(),
    }),
    resolveSpaceId: (input, core) => core.getItem(input.id)?.spaceId ?? null,
    validate: (input, core) => {
      const existing = core.getItem(input.id);
      if (existing) {
        validateCustomFieldValuesForDefinitions(
          existing.spaceId !== null ? core.listFieldDefinitions(existing.spaceId) : [],
          input.fields,
        );
      }
    },
    execute: (core, { id, fields, expectedVersion }, options) =>
      core.updateItem(id, { fields, expectedVersion }, options),
  }),
  defineCommand({
    id: "pages.create",
    owner: "pages",
    title: "Create Page",
    description: "Create a page, or the daily log of a day",
    mutation: true,
    undoable: true,
    inputSchema: CreatePageInputSchema,
    resolveSpaceId: (input) => input.spaceId ?? null,
    execute: (core, input, options) => core.createPage(input, options),
  }),
  defineCommand({
    id: "pages.update",
    owner: "pages",
    title: "Update Page",
    description: "Edit a Page's title, Markdown content, or links",
    mutation: true,
    undoable: true,
    inputSchema: UpdatePageInputSchema.extend({ id: z.string().min(1) }),
    resolveSpaceId: (input, core) =>
      input.spaceId !== undefined ? input.spaceId : (core.getPage(input.id)?.spaceId ?? null),
    validate: (input, core) => {
      const existing = core.getPage(input.id);
      const hasTargetedEdit = assertValidTargetedEditPatch(
        input,
        input.contentMd !== undefined,
        "text",
      );
      if (hasTargetedEdit) {
        if (!existing) {
          throw new B4WorkError("NOT_FOUND", `Page not found: ${input.id}`);
        }
        applyTargetedTextEdit(existing.contentMd, existing.title, input);
      }
      if (
        input.refactorWikiLinks &&
        input.title !== undefined &&
        existing &&
        input.title.trim() !== existing.title.trim() &&
        /[#|[\]\r\n]/.test(input.title.trim())
      ) {
        throw new B4WorkError(
          "VALIDATION",
          "Cannot refactor [[Wiki-Links]] when the new title contains #, |, [, or ] delimiters; rename without refactoring or choose another title",
        );
      }
    },
    execute: (core, { id, ...patch }, options) =>
      patch.refactorWikiLinks
        ? core.updatePageWithRefactor(id, patch, options).page
        : core.updatePage(id, patch, options),
  }),
  defineCommand({
    id: "pages.delete",
    owner: "pages",
    title: "Delete Page",
    description: "Soft-delete a Page",
    mutation: true,
    undoable: true,
    inputSchema: IdInputSchema,
    resolveSpaceId: (input, core) => core.getPage(input.id)?.spaceId ?? null,
    execute: (core, { id }, options) => {
      core.deletePage(id, options);
      return { deleted: true };
    },
  }),
  defineCommand({
    id: "pages.upsert_daily_log",
    owner: "pages",
    title: "Write the daily log",
    description: "Write in the daily log of a day, or start it",
    mutation: true,
    undoable: true,
    inputSchema: UpsertDailyLogInputSchema,
    resolveSpaceId: (input) => input.spaceId ?? null,
    validate: (input, core) => {
      const hasTargetedEdit = assertValidTargetedEditPatch(
        input,
        input.contentMd !== undefined,
        "text",
      );
      if (hasTargetedEdit) {
        const targetSpaceId = input.spaceId ?? core.peekDefaultSpaceId("pages");
        const existing = targetSpaceId
          ? core.listPages({
              kind: "daily_log",
              spaceId: targetSpaceId,
              dateKey: input.dateKey,
              limit: 1,
            })[0]
          : undefined;
        if (!existing) {
          throw new B4WorkError(
            "NOT_FOUND",
            `No daily log for ${input.dateKey} yet. Write text without find to start it.`,
          );
        }
        applyTargetedTextEdit(existing.contentMd, existing.title, input);
      }
    },
    execute: (core, input, options) => core.upsertDailyLog(input, options),
  }),
  defineCommand({
    id: "items.add_comment",
    owner: "core",
    title: "Add Item Comment",
    description: "Append a chronological note, question, answer, or handoff to an item's thread",
    mutation: true,
    undoable: true,
    inputSchema: CreateItemCommentInputSchema,
    resolveSpaceId: (input, core) => core.getItem(input.itemId)?.spaceId ?? null,
    execute: (core, input, options) => core.createItemComment(input, options),
  }),
  defineCommand({
    id: "items.update_comment",
    owner: "core",
    title: "Edit Item Comment",
    description: "Edit a human-authored comment in an item's thread (human-only)",
    mutation: true,
    undoable: true,
    inputSchema: UpdateItemCommentInputSchema,
    execute: (core, input, options) => core.updateItemComment(input, options),
  }),
  defineCommand({
    id: "items.delete_comment",
    owner: "core",
    title: "Delete Item Comment",
    description: "Soft-delete a comment from an item's thread (human-only)",
    mutation: true,
    undoable: true,
    inputSchema: DeleteItemCommentInputSchema,
    execute: (core, input, options) => {
      core.deleteItemComment(input.id, input.itemId, options);
      return { deleted: true };
    },
  }),
  defineCommand({
    id: "items.reply_and_handback",
    owner: "core",
    title: "Reply & Hand Back Item",
    description:
      "Post a human answer on an item and hand it back to an agent, clear Needs Me, or complete it atomically",
    mutation: true,
    undoable: true,
    inputSchema: ReplyToItemInputSchema,
    resolveSpaceId: (input, core) => core.getItem(input.itemId)?.spaceId ?? null,
    execute: (core, input, options) => core.replyToItem(input, options),
  }),
  defineCommand({
    id: "items.handoff_to_agent",
    owner: "agents",
    title: "Hand Off Item to Agent",
    description:
      "Human-only atomic handoff: sets waitingOn=agent, posts a handoff thread note, and optionally moves item to In Progress",
    mutation: true,
    undoable: true,
    inputSchema: HandoffToAgentInputSchema,
    resolveSpaceId: (input, core) => core.getItem(input.itemId)?.spaceId ?? null,
    execute: (core, input, options) => core.handoffItemToAgent(input, options),
  }),
  defineCommand({
    id: "agents.start_work",
    owner: "agents",
    title: "Start / Claim Agent Work",
    description:
      "Atomically claim an unblocked item, move it to In Progress, log a handoff note, and return Space instructions",
    mutation: true,
    undoable: true,
    inputSchema: StartAgentWorkInputSchema,
    resolveSpaceId: (input, core) => core.getItem(input.itemId)?.spaceId ?? null,
    execute: (core, input, options) => core.startAgentWork(input, options),
  }),
  defineCommand({
    id: "agents.ask_human",
    owner: "agents",
    title: "Ask Human (Needs Me)",
    description:
      "Flag an existing item or create a new one as waiting on the human with a concise question",
    mutation: true,
    undoable: true,
    inputSchema: AskHumanInputSchema,
    resolveSpaceId: (input, core) =>
      input.itemId ? (core.getItem(input.itemId)?.spaceId ?? null) : (input.spaceId ?? null),
    execute: (core, input, options) => core.askHuman(input, options),
  }),
  defineCommand({
    id: "agents.finish_work",
    owner: "agents",
    title: "Hand Off Finished Agent Work",
    description:
      "Mark an agent's work ready for human review (Needs Me) or mark it complete directly",
    mutation: true,
    undoable: true,
    inputSchema: FinishAgentWorkInputSchema,
    resolveSpaceId: (input, core) => core.getItem(input.itemId)?.spaceId ?? null,
    execute: (core, input, options) => core.finishAgentWork(input, options),
  }),
  defineCommand({
    id: "standing_orders.create",
    owner: "agents",
    title: "Create Standing Order",
    description: "Create a human-authored auto-approval rule for safe non-tainted agent proposals",
    mutation: true,
    undoable: false,
    inputSchema: CreateStandingOrderInputSchema,
    resolveSpaceId: (input) => input.spaceId ?? null,
    execute: (core, input, options) => core.createStandingOrder(input, options),
  }),
  defineCommand({
    id: "standing_orders.update",
    owner: "agents",
    title: "Update Standing Order",
    description: "Update or toggle a Standing Order rule",
    mutation: true,
    undoable: false,
    skipOwnerModuleCheck: true,
    inputSchema: UpdateStandingOrderInputSchema.extend({ id: z.string().min(1) }),
    resolveSpaceId: (input, core) =>
      input.spaceId !== undefined
        ? input.spaceId
        : (core.getStandingOrder(input.id)?.spaceId ?? null),
    execute: (core, { id, ...patch }, options) => core.updateStandingOrder(id, patch, options),
  }),
  defineCommand({
    id: "standing_orders.delete",
    owner: "agents",
    title: "Delete Standing Order",
    description: "Remove a Standing Order rule",
    mutation: true,
    undoable: false,
    skipOwnerModuleCheck: true,
    inputSchema: IdInputSchema,
    resolveSpaceId: (input, core) => core.getStandingOrder(input.id)?.spaceId ?? null,
    execute: (core, { id }, options) => {
      core.deleteStandingOrder(id, options);
      return { deleted: true };
    },
  }),
  defineCommand({
    id: "focus.start",
    owner: "today",
    title: "Start Focus Session",
    description:
      "Start a calm focus session (fixed length or open-ended) optionally linked to an item or Space",
    mutation: true,
    undoable: true,
    inputSchema: StartFocusSessionInputSchema,
    resolveSpaceId: (input, core) =>
      input.itemId
        ? (core.getItem(input.itemId)?.spaceId ?? input.spaceId ?? null)
        : (input.spaceId ?? null),
    execute: (core, input, options) => core.startFocusSession(input, options),
  }),
  defineCommand({
    id: "focus.pause",
    owner: "today",
    title: "Pause Focus Session",
    description: "Pause the running focus session so break time does not count",
    mutation: true,
    undoable: true,
    inputSchema: IdInputSchema,
    resolveSpaceId: (input, core) => {
      const session = core.getFocusSession(input.id);
      if (!session) return null;
      return session.itemId
        ? (core.getItem(session.itemId)?.spaceId ?? session.spaceId)
        : session.spaceId;
    },
    execute: (core, { id }, options) => core.pauseFocusSession(id, options),
  }),
  defineCommand({
    id: "focus.resume",
    owner: "today",
    title: "Resume Focus Session",
    description: "Resume the paused focus session",
    mutation: true,
    undoable: true,
    inputSchema: IdInputSchema,
    resolveSpaceId: (input, core) => {
      const session = core.getFocusSession(input.id);
      if (!session) return null;
      return session.itemId
        ? (core.getItem(session.itemId)?.spaceId ?? session.spaceId)
        : session.spaceId;
    },
    execute: (core, { id }, options) => core.resumeFocusSession(id, options),
  }),
  defineCommand({
    id: "focus.check_in",
    owner: "today",
    title: "Confirm Open-Ended Focus Session",
    description: "Confirm you are still working on an open-ended focus session",
    mutation: true,
    undoable: true,
    inputSchema: IdInputSchema,
    resolveSpaceId: (input, core) => {
      const session = core.getFocusSession(input.id);
      if (!session) return null;
      return session.itemId
        ? (core.getItem(session.itemId)?.spaceId ?? session.spaceId)
        : session.spaceId;
    },
    execute: (core, { id }, options) => core.checkInFocusSession(id, options),
  }),
  defineCommand({
    id: "focus.complete",
    owner: "today",
    title: "Complete Focus Session",
    description: "Complete the active focus session and log focused minutes",
    mutation: true,
    undoable: true,
    inputSchema: CompleteFocusSessionInputSchema,
    resolveSpaceId: (input, core) => {
      const session = core.getFocusSession(input.id);
      if (!session) return null;
      return session.itemId
        ? (core.getItem(session.itemId)?.spaceId ?? session.spaceId)
        : session.spaceId;
    },
    execute: (core, input, options) => core.completeFocusSession(input, options),
  }),
  defineCommand({
    id: "focus.cancel",
    owner: "today",
    title: "Stop Focus Session",
    description: "Stop the active focus session without logging time",
    mutation: true,
    undoable: true,
    inputSchema: IdInputSchema,
    resolveSpaceId: (input, core) => {
      const session = core.getFocusSession(input.id);
      if (!session) return null;
      return session.itemId
        ? (core.getItem(session.itemId)?.spaceId ?? session.spaceId)
        : session.spaceId;
    },
    execute: (core, { id }, options) => core.cancelFocusSession(id, options),
  }),
  defineCommand({
    id: "focus.extend",
    owner: "today",
    title: "Extend Focus Session",
    description: "Extend the running focus session duration (up to 240m total)",
    mutation: true,
    undoable: true,
    inputSchema: ExtendFocusSessionInputSchema,
    resolveSpaceId: (input, core) => {
      const session = core.getFocusSession(input.id);
      if (!session) return null;
      return session.itemId
        ? (core.getItem(session.itemId)?.spaceId ?? session.spaceId)
        : session.spaceId;
    },
    execute: (core, input, options) => core.extendFocusSession(input, options),
  }),
  defineCommand({
    id: "trash.restore",
    owner: "core",
    title: "Restore From Trash",
    description: "Restore a soft-deleted Item, Page, Space, Habit, or Cycle from the trash",
    mutation: true,
    undoable: true,
    inputSchema: RestoreTrashInputSchema,
    execute: (core, input, options) => core.restoreFromTrash(input, options),
  }),
  defineCommand({
    id: "focus.log_manual",
    owner: "today",
    title: "Log Manual Focus Session",
    description: "Record a completed focus block retroactively without running the live timer",
    mutation: true,
    undoable: true,
    inputSchema: LogManualFocusSessionInputSchema,
    execute: (core, input, options) => core.logManualFocusSession(input, options),
  }),
  defineCommand({
    id: "focus.update",
    owner: "today",
    title: "Update Focus Session",
    description: "Edit a finished focus session's minutes, day, item, or note",
    mutation: true,
    undoable: true,
    inputSchema: UpdateFocusSessionInputSchema.extend({ id: z.string().min(1) }),
    resolveSpaceId: (input, core) => {
      const session = core.getFocusSession(input.id);
      if (!session) return null;
      return session.itemId
        ? (core.getItem(session.itemId)?.spaceId ?? session.spaceId)
        : session.spaceId;
    },
    execute: (core, { id, ...patch }, options) => core.updateFocusSession(id, patch, options),
  }),
  defineCommand({
    id: "focus.delete",
    owner: "today",
    title: "Delete Focus Session",
    description: "Soft-delete a logged focus session",
    mutation: true,
    undoable: true,
    inputSchema: IdInputSchema,
    execute: (core, { id }, options) => {
      core.deleteFocusSession(id, options);
      return { deleted: true };
    },
  }),
  defineCommand({
    id: "page_templates.create",
    owner: "pages",
    title: "Save Page Template",
    description: "Save a reusable user-authored Markdown page template",
    mutation: true,
    undoable: true,
    inputSchema: CreateUserPageTemplateInputSchema,
    execute: (core, input, options) => core.createUserPageTemplate(input, options),
  }),
  defineCommand({
    id: "page_templates.update",
    owner: "pages",
    title: "Update Page Template",
    description: "Update a saved custom page template",
    mutation: true,
    undoable: true,
    inputSchema: UpdateUserPageTemplateInputSchema.extend({ id: z.string().min(1) }),
    execute: (core, { id, ...patch }, options) => core.updateUserPageTemplate(id, patch, options),
  }),
  defineCommand({
    id: "page_templates.delete",
    owner: "pages",
    title: "Delete Page Template",
    description: "Delete a saved custom page template",
    mutation: true,
    undoable: true,
    inputSchema: IdInputSchema,
    execute: (core, { id }, options) => {
      core.deleteUserPageTemplate(id, options);
      return { deleted: true };
    },
  }),
];

const COMMAND_MAP = new Map(COMMAND_DEFINITIONS.map((def) => [def.id, def]));

/** Meta/system/undo/standing-order/personal-focus commands that agents may NEVER queue through Proposals. */
const PROPOSAL_BLOCKED_COMMANDS = new Set([
  "modules.set",
  "presets.apply",
  "onboarding.complete",
  "onboarding.update_first_steps",
  "sample.add",
  "sample.remove",
  "events.undo",
  "events.undo_batch",
  "events.redo_batch",
  "standing_orders.create",
  "standing_orders.update",
  "standing_orders.delete",
  "focus.start",
  "focus.pause",
  "focus.resume",
  "focus.check_in",
  "focus.extend",
  "focus.complete",
  "focus.cancel",
  "focus.log_manual",
  "focus.update",
  "focus.delete",
  "trash.restore",
  "spaces.reorder",
  "lists.reorder",
  "items.update_comment",
  "items.delete_comment",
  "items.reply_and_handback",
  "items.handoff_to_agent",
  "items.archive_done",
  "today.welcome_back_clear",
  "today.reorder_items",
  "habits.reorder",
  "habits.set_break",
  "page_templates.create",
  "page_templates.update",
  "page_templates.delete",
]);

export class CommandRegistry {
  private readonly core: B4WorkCore;

  constructor(core: B4WorkCore) {
    this.core = core;
  }

  listActiveCommands(spaceId?: string | null): CommandDescriptor[] {
    const modules = this.core.listEffectiveModules(spaceId);
    const activeSet = new Set(
      modules
        .filter((m) => (spaceId ? m.effectiveEnabled : m.globalMode !== "disabled"))
        .map((m) => m.manifest.id),
    );

    return COMMAND_DEFINITIONS.filter(
      (def) => def.owner === "core" || activeSet.has(def.owner),
    ).map(({ id, owner, title, description, mutation, undoable }) => ({
      id,
      owner,
      title,
      description,
      mutation,
      undoable,
    }));
  }

  hasCommand(commandId: string): boolean {
    return COMMAND_MAP.has(commandId);
  }

  isProposable(commandId: string): boolean {
    return COMMAND_MAP.has(commandId) && !PROPOSAL_BLOCKED_COMMANDS.has(commandId);
  }

  /**
   * Rejects privileged / internal item and page fields (`id`, `source`, `externalRef`, arbitrary
   * `meta`) for agent callers BEFORE Zod strips unknown keys or hits DB uniqueness lookups.
   */
  assertAgentRawCommandPayload(
    commandId: string,
    rawPayload: unknown,
    mode: "command" | "proposal" = "command",
  ): void {
    if (!rawPayload || typeof rawPayload !== "object" || Array.isArray(rawPayload)) return;
    const errorCode = mode === "proposal" ? "VALIDATION" : "FORBIDDEN";
    const subject =
      mode === "proposal" ? `Proposals for "${commandId}"` : `Agents running "${commandId}"`;
    const ALLOWED_CREATE_META_KEYS = new Set(["links", "startTime"]);

    const checkCreateItemObj = (rawObj: unknown, cmdName: string) => {
      if (!rawObj || typeof rawObj !== "object" || Array.isArray(rawObj)) return;
      const obj = rawObj as Record<string, unknown>;
      if (Object.hasOwn(obj, "id") && obj.id !== undefined) {
        throw new B4WorkError(errorCode, `${subject} cannot specify an explicit item ID.`);
      }
      if (Object.hasOwn(obj, "source") && obj.source !== undefined) {
        throw new B4WorkError(errorCode, `${subject} cannot specify item source.`);
      }
      if (Object.hasOwn(obj, "externalRef") && obj.externalRef !== undefined) {
        throw new B4WorkError(errorCode, `${subject} cannot set externalRef on items.`);
      }
      if (
        Object.hasOwn(obj, "meta") &&
        obj.meta !== undefined &&
        obj.meta !== null &&
        typeof obj.meta === "object" &&
        !Array.isArray(obj.meta)
      ) {
        const metaObj = obj.meta as Record<string, unknown>;
        if (Object.hasOwn(metaObj, "email") || metaObj.connector === "email") {
          throw new B4WorkError(errorCode, "Agents cannot set verified email metadata.");
        }
        const extraMetaKeys = Object.keys(metaObj).filter((k) => !ALLOWED_CREATE_META_KEYS.has(k));
        if (extraMetaKeys.length > 0) {
          throw new B4WorkError(
            errorCode,
            `${mode === "proposal" ? `Proposals for "${cmdName}"` : `Agents running "${cmdName}"`} cannot set internal meta keys (${extraMetaKeys.join(", ")})`,
          );
        }
      }
    };

    const checkUpdateItemObj = (rawObj: unknown) => {
      if (!rawObj || typeof rawObj !== "object" || Array.isArray(rawObj)) return;
      const obj = rawObj as Record<string, unknown>;
      if (Object.hasOwn(obj, "source") && obj.source !== undefined) {
        throw new B4WorkError(errorCode, `${subject} cannot modify item source.`);
      }
      if (Object.hasOwn(obj, "externalRef") && obj.externalRef !== undefined) {
        throw new B4WorkError(errorCode, `${subject} cannot modify item externalRef.`);
      }
      if (Object.hasOwn(obj, "meta") && obj.meta !== undefined) {
        if (
          obj.meta &&
          typeof obj.meta === "object" &&
          !Array.isArray(obj.meta) &&
          (Object.hasOwn(obj.meta, "email") ||
            (obj.meta as Record<string, unknown>).connector === "email")
        ) {
          throw new B4WorkError(errorCode, "Agents cannot modify verified email metadata.");
        }
        throw new B4WorkError(
          errorCode,
          `${subject} cannot set meta directly; use addLinks, removeLinkUrls, clearLinks, or startTime instead`,
        );
      }
    };

    if (commandId === "items.create") {
      checkCreateItemObj(rawPayload, "items.create");
    } else if (commandId === "items.instantiate_template") {
      checkCreateItemObj(rawPayload, "items.instantiate_template");
    } else if (commandId === "items.create_plan") {
      const items = (rawPayload as { items?: unknown }).items;
      if (Array.isArray(items)) {
        for (const rawItem of items) {
          checkCreateItemObj(rawItem, "items.create_plan");
          if (
            rawItem &&
            typeof rawItem === "object" &&
            Array.isArray((rawItem as { subtasks?: unknown }).subtasks)
          ) {
            for (const rawSub of (rawItem as { subtasks: unknown[] }).subtasks) {
              checkCreateItemObj(rawSub, "items.create_plan");
            }
          }
        }
      }
    } else if (commandId === "items.update") {
      checkUpdateItemObj(rawPayload);
    } else if (commandId === "items.bulk_update") {
      const patch = (rawPayload as { patch?: unknown }).patch;
      if (patch && typeof patch === "object" && !Array.isArray(patch)) {
        const patchObj = patch as Record<string, unknown>;
        if (Object.hasOwn(patchObj, "id") && patchObj.id !== undefined) {
          throw new B4WorkError(errorCode, `${subject} cannot modify item ID.`);
        }
        checkUpdateItemObj(patchObj);
      }
    } else if (commandId === "pages.create") {
      const obj = rawPayload as Record<string, unknown>;
      if (Object.hasOwn(obj, "id") && obj.id !== undefined) {
        throw new B4WorkError(errorCode, `${subject} cannot specify an explicit page ID.`);
      }
    }
  }

  validateProposalCommand(
    commandId: string,
    rawPayload: unknown,
    requestedSpaceId?: string | null,
    options?: { checkAgentAccess?: boolean },
  ): { parsed: Record<string, unknown>; targetSpaceId: string | null } {
    if (!this.isProposable(commandId)) {
      throw new B4WorkError("VALIDATION", `Command "${commandId}" is not allowed in proposals`);
    }
    const def = COMMAND_MAP.get(commandId);
    if (!def) {
      throw new B4WorkError("NOT_FOUND", `Unknown command: ${commandId}`);
    }
    // Block privileged Space fields (`repoPath`, and `settings` except `agentInstructions` on `spaces.update`)
    // in proposals BEFORE Zod strips unknown keys!
    if (
      (commandId === "spaces.create" || commandId === "spaces.update") &&
      rawPayload &&
      typeof rawPayload === "object"
    ) {
      if (Object.hasOwn(rawPayload, "repoPath")) {
        throw new B4WorkError(
          "VALIDATION",
          `Command "${commandId}" proposals cannot set or modify Space repoPath`,
        );
      }
      if (Object.hasOwn(rawPayload, "settings")) {
        if (commandId === "spaces.create") {
          throw new B4WorkError(
            "VALIDATION",
            `Command "${commandId}" proposals cannot set Space settings directly`,
          );
        }
        const rawSettings = (rawPayload as { settings?: unknown }).settings;
        if (rawSettings === null || typeof rawSettings !== "object" || Array.isArray(rawSettings)) {
          throw new B4WorkError(
            "VALIDATION",
            `Command "${commandId}" proposals cannot set or modify Space settings`,
          );
        }
        const disallowedKeys = Object.keys(rawSettings as Record<string, unknown>).filter(
          (k) => k !== "agentInstructions",
        );
        if (disallowedKeys.length > 0) {
          throw new B4WorkError(
            "VALIDATION",
            `Command "${commandId}" proposals cannot set or modify Space settings (${disallowedKeys.join(", ")})`,
          );
        }
      }
    }
    // Block explicit IDs, source/externalRef spoofing, and internal item metadata BEFORE Zod parses!
    this.assertAgentRawCommandPayload(commandId, rawPayload, "proposal");
    const parsed = def.inputSchema.parse(rawPayload) as Record<string, unknown>;
    const validateMetaLinks = (meta: unknown) => {
      if (meta && typeof meta === "object") {
        const links = (meta as { links?: unknown }).links;
        if (Array.isArray(links)) {
          for (const entry of links) {
            const url =
              entry && typeof entry === "object" ? (entry as { url?: unknown }).url : undefined;
            const check = validateItemLinkUrl(url);
            if (!check.ok) {
              throw new B4WorkError("VALIDATION", check.error);
            }
          }
        }
      }
    };
    if (commandId === "items.create") {
      validateMetaLinks(parsed.meta);
    }
    if (commandId === "items.create_plan" && Array.isArray(parsed.items)) {
      for (const item of parsed.items as Array<{
        meta?: unknown;
        subtasks?: Array<{ meta?: unknown }>;
      }>) {
        validateMetaLinks(item.meta);
        for (const sub of item.subtasks ?? []) {
          validateMetaLinks(sub.meta);
        }
      }
    }
    if (
      commandId === "items.add_comment" &&
      (parsed.kind === "answer" || parsed.kind === "approved")
    ) {
      throw new B4WorkError(
        "VALIDATION",
        `Proposals for "items.add_comment" cannot use kind "${parsed.kind}"`,
      );
    }
    if (options?.checkAgentAccess) {
      this.assertAgentAccessForCommand(commandId, parsed);
      const touched = this.collectTouchedSpacesForCommand(commandId, parsed);
      const agentOptions: MutationOptions = { actor: { type: "agent", id: "agent" } };
      for (const spaceId of touched) {
        assertSpaceNotArchivedForAgent(
          { conn: this.core.conn } as CoreContext,
          spaceId,
          agentOptions,
        );
      }
    }
    def.validate?.(parsed, this.core);
    const targetSpaceId = def.resolveSpaceId ? def.resolveSpaceId(parsed, this.core) : null;
    if (
      requestedSpaceId !== undefined &&
      requestedSpaceId !== null &&
      requestedSpaceId !== targetSpaceId
    ) {
      throw new B4WorkError(
        "VALIDATION",
        `Proposal spaceId "${requestedSpaceId}" does not match target entity Space "${targetSpaceId ?? "none"}"`,
      );
    }
    const effectiveSpaceId = targetSpaceId;
    if (def.owner !== "core") {
      this.core.assertModuleEnabled(def.owner, effectiveSpaceId);
    }
    return { parsed, targetSpaceId: effectiveSpaceId };
  }

  parseCommandInput(commandId: string, rawInput: unknown): Record<string, unknown> {
    const def = COMMAND_MAP.get(commandId);
    if (!def) {
      throw new B4WorkError("NOT_FOUND", `Unknown command: ${commandId}`);
    }
    return def.inputSchema.parse(rawInput) as Record<string, unknown>;
  }

  /**
   * Resolves every Space touched by `commandId` (source, destination, parent, linked item, or
   * global `null` scope). Shared by closed-Space enforcement and ask-first proposal routing.
   */
  collectTouchedSpacesForCommand(
    commandId: string,
    parsed: Record<string, unknown>,
  ): Set<string | null> {
    const def = COMMAND_MAP.get(commandId);
    const touched = new Set<string | null>();
    if (!def || commandId === "events.undo_batch") {
      return touched;
    }
    // Multi-item bulk commands resolve each target item's Space individually instead of collapsing
    // cross-Space batches to `null` (which would falsely fail or misreport in `per_space` mode).
    const isBulkItems =
      commandId === "items.bulk_update" ||
      commandId === "items.bulk_delete" ||
      commandId === "items.create_plan" ||
      commandId === "board.reorder_items" ||
      commandId === "items.reorder_subtasks";
    if (!isBulkItems) {
      if (def.resolveSpaceId) {
        touched.add(def.resolveSpaceId(parsed, this.core));
      } else {
        touched.add(null);
      }
    }
    const addStatusSpace = (value: unknown) => {
      if (typeof value !== "string") return;
      const status = this.core.getStatus(value);
      if (status) touched.add(status.spaceId);
    };
    const addCycleSpace = (value: unknown) => {
      if (typeof value !== "string") return;
      const cycle = this.core.getCycle(value);
      if (cycle) touched.add(cycle.spaceId);
    };
    const addListSpace = (value: unknown) => {
      if (typeof value !== "string") return;
      const list = this.core.getList(value);
      if (list) touched.add(list.spaceId);
    };
    const addLabelSpaces = (value: unknown) => {
      if (!Array.isArray(value)) return;
      for (const rawId of value) {
        if (typeof rawId !== "string") continue;
        const label = this.core.getLabel(rawId);
        // Global labels (`spaceId === null`) are usable on open-Space items even in `per_space` mode.
        if (label && label.spaceId !== null) touched.add(label.spaceId);
      }
    };
    if (commandId === "items.create_plan" && Array.isArray(parsed.items)) {
      for (const rawItem of parsed.items as Array<{
        spaceId?: unknown;
        listId?: unknown;
        parentId?: unknown;
        statusId?: unknown;
        cycleId?: unknown;
        labelIds?: unknown;
        blockedByIds?: unknown;
        subtasks?: Array<{
          listId?: unknown;
          statusId?: unknown;
          labelIds?: unknown;
          blockedByIds?: unknown;
        }>;
      }>) {
        let resolvedSpaceId: string | null = null;
        if (typeof rawItem.spaceId === "string" || rawItem.spaceId === null) {
          resolvedSpaceId = rawItem.spaceId;
        } else if (typeof rawItem.parentId === "string") {
          resolvedSpaceId = this.core.getItem(rawItem.parentId)?.spaceId ?? null;
        } else if (typeof rawItem.listId === "string") {
          resolvedSpaceId = this.core.getList(rawItem.listId)?.spaceId ?? null;
        }
        touched.add(resolvedSpaceId);
        if (typeof rawItem.listId === "string") {
          const list = this.core.getList(rawItem.listId);
          if (list) touched.add(list.spaceId);
        }
        if (typeof rawItem.parentId === "string") {
          const parent = this.core.getItem(rawItem.parentId);
          if (parent) touched.add(parent.spaceId);
        }
        addStatusSpace(rawItem.statusId);
        addCycleSpace(rawItem.cycleId);
        addLabelSpaces(rawItem.labelIds);
        const collectBlockers = (rawIds: unknown) => {
          if (!Array.isArray(rawIds)) return;
          for (const bid of rawIds) {
            if (typeof bid === "string") {
              const blocker = this.core.getItem(bid);
              if (blocker) touched.add(blocker.spaceId);
            }
          }
        };
        collectBlockers(rawItem.blockedByIds);
        for (const sub of rawItem.subtasks ?? []) {
          addListSpace(sub.listId);
          addStatusSpace(sub.statusId);
          addLabelSpaces(sub.labelIds);
          collectBlockers(sub.blockedByIds);
        }
      }
    }
    if ("spaceId" in parsed && (typeof parsed.spaceId === "string" || parsed.spaceId === null)) {
      touched.add(parsed.spaceId);
    }
    addListSpace(parsed.listId);
    addStatusSpace(parsed.statusId);
    addStatusSpace(parsed.fallbackStatusId);
    addCycleSpace(parsed.cycleId);
    addCycleSpace(parsed.moveOpenItemsTo);
    addLabelSpaces(parsed.labelIds);
    addLabelSpaces(parsed.addLabelIds);
    addLabelSpaces(parsed.removeLabelIds);
    if ("patch" in parsed && parsed.patch && typeof parsed.patch === "object") {
      const patchObj = parsed.patch as Record<string, unknown>;
      if (typeof patchObj.spaceId === "string" || patchObj.spaceId === null) {
        touched.add(patchObj.spaceId);
      }
      if (typeof patchObj.parentId === "string") {
        const parent = this.core.getItem(patchObj.parentId);
        if (parent) touched.add(parent.spaceId);
      }
      addListSpace(patchObj.listId);
      addStatusSpace(patchObj.statusId);
      addCycleSpace(patchObj.cycleId);
      addLabelSpaces(patchObj.labelIds);
      addLabelSpaces(patchObj.addLabelIds);
      addLabelSpaces(patchObj.removeLabelIds);
    }
    if ("ids" in parsed && Array.isArray(parsed.ids)) {
      for (const rawId of parsed.ids) {
        if (typeof rawId !== "string") continue;
        if (commandId === "habits.reorder") {
          const habit = this.core.getHabit(rawId);
          if (habit) touched.add(habit.spaceId);
        } else if (commandId === "lists.reorder") {
          const list = this.core.getList(rawId);
          if (list) touched.add(list.spaceId);
        } else if (commandId === "spaces.reorder") {
          touched.add(rawId);
        } else {
          const item = this.core.getItem(rawId);
          if (item) touched.add(item.spaceId);
        }
      }
    }
    if ("moves" in parsed && Array.isArray(parsed.moves)) {
      for (const move of parsed.moves) {
        if (!move || typeof move !== "object") continue;
        const moveId = (move as { id?: unknown }).id;
        if (typeof moveId === "string") {
          const item = this.core.getItem(moveId);
          if (item) touched.add(item.spaceId);
        }
        addStatusSpace((move as { statusId?: unknown }).statusId);
      }
    }
    if ("blockedByIds" in parsed && Array.isArray(parsed.blockedByIds)) {
      for (const rawId of parsed.blockedByIds) {
        if (typeof rawId === "string") {
          const blocker = this.core.getItem(rawId);
          if (blocker) touched.add(blocker.spaceId);
        }
      }
    }
    // Commands whose `resolveSpaceId` prefers `input.spaceId` (the destination) must ALSO check
    // the existing entity's current `spaceId`, preventing cross-Space theft out of disabled Spaces.
    if ("id" in parsed && typeof parsed.id === "string") {
      if (commandId === "items.update" || commandId === "intake.triage") {
        const existing = this.core.getItem(parsed.id);
        if (existing) touched.add(existing.spaceId);
      } else if (commandId === "pages.update") {
        const existing = this.core.getPage(parsed.id);
        if (existing) touched.add(existing.spaceId);
      } else if (commandId === "habits.update") {
        const existing = this.core.getHabit(parsed.id);
        if (existing) touched.add(existing.spaceId);
      } else if (commandId === "standing_orders.update") {
        const existing = this.core.getStandingOrder(parsed.id);
        if (existing) touched.add(existing.spaceId);
      }
    }
    if ("parentId" in parsed && typeof parsed.parentId === "string") {
      const parent = this.core.getItem(parsed.parentId);
      if (parent) touched.add(parent.spaceId);
    }
    if ("linkedItemId" in parsed && typeof parsed.linkedItemId === "string") {
      const linked = this.core.getItem(parsed.linkedItemId);
      if (linked) touched.add(linked.spaceId);
    }
    if ("habitId" in parsed && typeof parsed.habitId === "string") {
      const habit = this.core.getHabit(parsed.habitId);
      if (habit) touched.add(habit.spaceId);
    }
    if ("habitIds" in parsed && Array.isArray(parsed.habitIds)) {
      for (const rawId of parsed.habitIds) {
        if (typeof rawId !== "string") continue;
        const habit = this.core.getHabit(rawId);
        if (habit) touched.add(habit.spaceId);
      }
    }
    return touched;
  }

  /**
   * Enforces the `agents` module gate for every Space touched by `commandId` (source, destination,
   * parent, linked item, or global scope) when called by an agent actor.
   */
  assertAgentAccessForCommand(commandId: string, parsed: Record<string, unknown>): void {
    this.core.assertAgentsNotDisabled();
    const touched = this.collectTouchedSpacesForCommand(commandId, parsed);
    for (const spaceId of touched) {
      this.core.assertAgentsAllowedForAgent(spaceId);
    }
  }

  execute(commandId: string, rawInput: unknown, options: MutationOptions = {}): unknown {
    const def = COMMAND_MAP.get(commandId);
    if (!def) {
      throw new B4WorkError("NOT_FOUND", `Unknown command: ${commandId}`);
    }

    if (options.actor?.type === "agent" && !options.allowInternalAgentFields) {
      this.assertAgentRawCommandPayload(commandId, rawInput, "command");
    }

    const parsed = def.inputSchema.parse(rawInput);

    if (options.actor?.type === "agent" && !options.humanApproved) {
      this.assertAgentAccessForCommand(commandId, parsed as Record<string, unknown>);
    }

    def.validate?.(parsed, this.core);

    if (def.owner !== "core" && !def.skipOwnerModuleCheck) {
      const targetSpaceId = def.resolveSpaceId ? def.resolveSpaceId(parsed, this.core) : null;
      this.core.assertModuleEnabled(def.owner, targetSpaceId);
    }

    return def.execute(this.core, parsed, options);
  }
}

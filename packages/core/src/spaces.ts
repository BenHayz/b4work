import { randomUUID } from "node:crypto";
import {
  type BootstrapSpaceProject,
  type CreateFieldDefinitionInput,
  type CreateSpaceInput,
  type CreateSpaceItemTemplateInput,
  DateKeySchema,
  DEFAULT_LIST_NAME,
  type DeletedFieldDefinitionSummary,
  type FieldDefinition,
  type FieldType,
  isProjectSpace,
  MAX_SPACE_ITEM_TEMPLATES,
  type ModuleConfigRecord,
  normalizeLabelName,
  type ReorderSpacesInput,
  RequestFieldsSchema,
  type Space,
  SpaceAgentInstructionsSchema,
  type SpaceDeleteInfo,
  type SpaceItemTemplate,
  SpaceItemTemplateSchema,
  SpaceItemTemplatesArraySchema,
  SpaceSavedViewsArraySchema,
  SpaceSettingsPatchSchema,
  type SpaceTemplate,
  type SpaceWithMeta,
  type Status,
  SubtaskStatusesModeSchema,
  type UpdateFieldDefinitionInput,
  type UpdateSpaceInput,
  type UpdateSpaceItemTemplateInput,
  uncheckChecklistBoxes,
} from "@b4work/contracts";
import { isOpenGroup, statusKind } from "@b4work/contracts/statuses";
import { resolveEffectiveModules, SPACE_TEMPLATES } from "@b4work/modules";
import { ZodError, ZodRealError } from "zod";
import { compareNames } from "./collation.ts";
import type { CoreContext, MutationOptions } from "./context.ts";
import { assertStillVersion, B4WorkError } from "./errors.ts";
import { findActiveFocusSessionsForSpace, unlinkActiveFocusSessionsForSpace } from "./focus.ts";
import { resolveEntityId } from "./ids.ts";
import { IS_OPEN_SQL, IS_TOP_LEVEL_SQL } from "./itemSql.ts";
import { createLabel, listLabels, validateLabelIdsForSpace } from "./labels.ts";
import { closeGaps, moveInList, placeInList } from "./listOrder.ts";
import {
  deepEqual,
  deriveFieldKey,
  type FieldDefinitionRow,
  isStashedFieldKey,
  type ModuleConfigRow,
  mapFieldDefinitionRow,
  mapModuleConfigRow,
  mapSpaceRow,
  mapStatusRow,
  randomFieldKey,
  type SpaceRow,
  type StatusRow,
  safeJsonParse,
} from "./mappers.ts";
import { listEffectiveModules, setModuleConfig } from "./modules.ts";
import { createProject, listBootstrapProjectsBySpace } from "./projects.ts";

// ---------------------------------------------------------------------------
// Spaces
// ---------------------------------------------------------------------------

export interface ListSpacesOptions {
  /** Defaults to `true` so lookups, Metrics, Weekly review, search, and exports resolve archived Spaces. */
  includeArchived?: boolean;
  /** Return only archived Spaces. */
  archivedOnly?: boolean;
}

export function listSpaces(ctx: CoreContext, options: ListSpacesOptions = {}): Space[] {
  const clauses = ["deleted_at IS NULL"];
  if (options.archivedOnly) {
    clauses.push("archived_at IS NOT NULL");
  } else if (options.includeArchived === false) {
    clauses.push("archived_at IS NULL");
  }
  const rows = ctx.conn.db
    .prepare(
      `SELECT * FROM spaces
       WHERE ${clauses.join(" AND ")}
       ORDER BY position ASC, created_at ASC, rowid ASC`,
    )
    .all() as unknown as SpaceRow[];
  return rows.map(mapSpaceRow);
}

export function listSpacesWithMeta(
  ctx: CoreContext,
  options: ListSpacesOptions = {},
): SpaceWithMeta[] {
  const spaces = listSpaces(ctx, options);
  if (spaces.length === 0) return [];

  const globalConfigRows = ctx.conn.db
    .prepare("SELECT * FROM module_configs WHERE space_id IS NULL")
    .all() as unknown as ModuleConfigRow[];
  const globalConfigs = globalConfigRows.map(mapModuleConfigRow);

  // Batch-load all statuses, space module overrides, field defs, and active item counts (avoiding N+1!)
  const allStatusRows = ctx.conn.db
    .prepare("SELECT * FROM statuses ORDER BY space_id ASC, position ASC, rowid ASC")
    .all() as unknown as StatusRow[];
  const statusesBySpace = new Map<string, Status[]>();
  for (const row of allStatusRows) {
    const list = statusesBySpace.get(row.space_id) ?? [];
    list.push(mapStatusRow(row));
    statusesBySpace.set(row.space_id, list);
  }

  const allSpaceConfigRows = ctx.conn.db
    .prepare("SELECT * FROM module_configs WHERE space_id IS NOT NULL")
    .all() as unknown as ModuleConfigRow[];
  const configsBySpace = new Map<string, ModuleConfigRecord[]>();
  for (const row of allSpaceConfigRows) {
    if (!row.space_id) continue;
    const list = configsBySpace.get(row.space_id) ?? [];
    list.push(mapModuleConfigRow(row));
    configsBySpace.set(row.space_id, list);
  }

  const allFieldDefRows = ctx.conn.db
    .prepare(
      `SELECT * FROM field_definitions WHERE deleted_at IS NULL
       ORDER BY space_id ASC, position ASC, rowid ASC`,
    )
    .all() as unknown as FieldDefinitionRow[];
  const fieldDefsBySpace = new Map<string, FieldDefinition[]>();
  for (const row of allFieldDefRows) {
    const list = fieldDefsBySpace.get(row.space_id) ?? [];
    list.push(mapFieldDefinitionRow(row));
    fieldDefsBySpace.set(row.space_id, list);
  }

  const itemCountsRows = ctx.conn.db
    .prepare(
      `SELECT i.space_id,
              COALESCE(SUM(CASE WHEN i.archived_at IS NULL AND ${IS_OPEN_SQL} THEN 1 ELSE 0 END), 0) AS open_cnt,
              COALESCE(SUM(CASE WHEN i.completed_at IS NOT NULL OR st."group" = 'done' THEN 1 ELSE 0 END), 0) AS done_cnt
       FROM items i
       LEFT JOIN statuses st ON st.id = i.status_id
       LEFT JOIN items parent ON parent.id = i.parent_id
       WHERE i.deleted_at IS NULL
         AND (i.archived_at IS NULL OR i.completed_at IS NOT NULL)
         AND (st."group" IS NULL OR st."group" != 'canceled')
         AND i.space_id IS NOT NULL
         AND ${IS_TOP_LEVEL_SQL}
       GROUP BY i.space_id`,
    )
    .all() as Array<{ space_id: string; open_cnt: number; done_cnt: number }>;
  const openCountBySpace = new Map(itemCountsRows.map((r) => [r.space_id, Number(r.open_cnt)]));
  const doneCountBySpace = new Map(itemCountsRows.map((r) => [r.space_id, Number(r.done_cnt)]));
  const projectsBySpace = listBootstrapProjectsBySpace(ctx);

  return spaces.map((space) => ({
    space,
    statuses: statusesBySpace.get(space.id) ?? [],
    modules: resolveEffectiveModules(globalConfigs, {
      spaceTemplate: space.template,
      spaceConfigs: configsBySpace.get(space.id) ?? [],
    }),
    fieldDefinitions: fieldDefsBySpace.get(space.id) ?? [],
    projects: projectsBySpace.get(space.id) ?? [],
    itemCount: openCountBySpace.get(space.id) ?? 0,
    doneItemCount: doneCountBySpace.get(space.id) ?? 0,
  }));
}

export function getSpaceRaw(ctx: CoreContext, id: string): Space | null {
  const row = ctx.conn.db.prepare("SELECT * FROM spaces WHERE id = ?").get(id) as unknown as
    | SpaceRow
    | undefined;
  return row ? mapSpaceRow(row) : null;
}

export function getSpace(ctx: CoreContext, id: string): Space | null {
  const space = getSpaceRaw(ctx, id);
  return space && space.deletedAt === null ? space : null;
}

export function getSpaceBySlug(ctx: CoreContext, slug: string): Space | null {
  const row = ctx.conn.db
    .prepare("SELECT * FROM spaces WHERE slug = ? AND deleted_at IS NULL")
    .get(slug) as unknown as SpaceRow | undefined;
  return row ? mapSpaceRow(row) : null;
}

/**
 * Refuses direct agent mutations targeting an archived Space.
 * Always call strictly AFTER `ctx.assertAgentsAllowedForAgent(spaceId)` so closed Spaces never
 * reveal whether they are archived.
 */
export function assertSpaceNotArchivedForAgent(
  ctx: CoreContext,
  spaceId: string | null,
  options: MutationOptions,
): void {
  if (options.actor?.type !== "agent" || options.humanApproved || spaceId === null) return;
  const space = getSpace(ctx, spaceId);
  if (space && space.archivedAt !== null) {
    throw new B4WorkError(
      "VALIDATION",
      `The Space "${space.name}" is archived. Unarchive it first.`,
    );
  }
}

export interface InitialSpaceStatusSpec {
  group: Status["group"];
  name: string;
  color?: string;
  isDefault?: boolean;
}

export function createSpace(
  ctx: CoreContext,
  input: CreateSpaceInput,
  options: MutationOptions & {
    initialStatuses?: readonly InitialSpaceStatusSpec[];
    /** Internal: skip auto-creating the default "General" list when an importer brings its own lists. */
    skipDefaultList?: boolean;
  } = {},
): SpaceWithMeta {
  if (options.actor?.type === "agent" && input.repoPath !== undefined) {
    throw new B4WorkError("FORBIDDEN", "Agents can't choose the project folder of a Space");
  }
  if (
    options.actor?.type === "agent" &&
    !options.humanApproved &&
    (input.statuses !== undefined ||
      input.templates !== undefined ||
      input.instructions !== undefined)
  ) {
    throw new B4WorkError(
      "FORBIDDEN",
      "Agents can only propose Space statuses, templates, or instructions for human approval",
    );
  }
  const templateKey: SpaceTemplate = input.template ?? "project";
  const templateSpec = SPACE_TEMPLATES[templateKey];
  const targetDate = input.targetDate ?? null;
  if (targetDate !== null && !isProjectSpace({ template: templateKey })) {
    throw new B4WorkError("VALIDATION", "Only project Spaces can have a target date.");
  }

  return ctx.conn.transaction(() => {
    const id = resolveEntityId(
      input.id,
      (candidate) => Boolean(getSpaceRaw(ctx, candidate)),
      "space",
    );
    const now = ctx.nowIso();
    const slug = generateUniqueSlug(ctx, input.name);
    const description = input.description ?? "";
    const icon = input.icon ?? templateSpec.icon;
    const color = input.color ?? templateSpec.color;
    const repoPath = input.repoPath ?? null;
    const nextPosRow = ctx.conn.db
      .prepare(
        "SELECT COALESCE(MAX(position) + 1, 0) AS next_pos FROM spaces WHERE deleted_at IS NULL",
      )
      .get() as { next_pos: number };
    const position = Number(nextPosRow.next_pos ?? 0);

    // Validate optional statuses before writing anything
    let statusSpecs: Array<{
      group: Status["group"];
      name: string;
      color: string;
      isDefault: boolean;
    }>;
    if (input.statuses !== undefined) {
      if (input.statuses.length === 0) {
        throw new B4WorkError("VALIDATION", "A Space needs at least one open status.");
      }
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
      const hasOpen = input.statuses.some((s) => isOpenGroup(s.group));
      if (!hasOpen) {
        throw new B4WorkError(
          "VALIDATION",
          "A Space needs at least one open status (backlog, todo, or in_progress).",
        );
      }
      const autoDefaultIndex =
        defaultCount === 1
          ? -1
          : input.statuses.findIndex((s) => s.group === "todo") !== -1
            ? input.statuses.findIndex((s) => s.group === "todo")
            : input.statuses.findIndex((s) => isOpenGroup(s.group));
      statusSpecs = input.statuses.map((spec, idx) => ({
        group: spec.group,
        name: spec.name.trim(),
        color: spec.color ?? statusKind(spec.group).color,
        isDefault: Boolean(spec.isDefault) || idx === autoDefaultIndex,
      }));
    } else if (options.initialStatuses && options.initialStatuses.length > 0) {
      statusSpecs = options.initialStatuses.map((spec) => ({
        group: spec.group,
        name: spec.name,
        color: spec.color ?? statusKind(spec.group).color,
        isDefault: Boolean(spec.isDefault),
      }));
      if (!statusSpecs.some((spec) => isOpenGroup(spec.group))) {
        statusSpecs.unshift({
          group: "todo",
          name: "To do",
          color: statusKind("todo").color,
          isDefault: true,
        });
      }
      const defaultOpenIdx = statusSpecs.findIndex(
        (spec) => spec.isDefault && isOpenGroup(spec.group),
      );
      const effectiveDefaultIdx =
        defaultOpenIdx !== -1
          ? defaultOpenIdx
          : statusSpecs.findIndex((spec) => isOpenGroup(spec.group));
      statusSpecs = statusSpecs.map((spec, idx) => ({
        ...spec,
        isDefault: idx === effectiveDefaultIdx,
      }));
    } else {
      statusSpecs = templateSpec.statuses.map((spec) => ({
        group: spec.group,
        name: spec.name,
        color: spec.color,
        isDefault: Boolean(spec.isDefault),
      }));
      const defaultOpenIdx = statusSpecs.findIndex(
        (spec) => spec.isDefault && isOpenGroup(spec.group),
      );
      const effectiveDefaultIdx =
        defaultOpenIdx !== -1
          ? defaultOpenIdx
          : statusSpecs.findIndex((spec) => isOpenGroup(spec.group));
      statusSpecs = statusSpecs.map((spec, idx) => ({
        ...spec,
        isDefault: idx === effectiveDefaultIdx,
      }));
    }

    // Validate optional Space labels and pre-allocate IDs so templates can reference them cleanly
    const preparedLabels: Array<{ id: string; name: string; color?: string }> = [];
    const newLabelIdByNorm = new Map<string, string>();
    if (input.labels && input.labels.length > 0) {
      for (const lbl of input.labels) {
        const trimmed = lbl.name.trim();
        const norm = normalizeLabelName(trimmed);
        if (newLabelIdByNorm.has(norm)) {
          throw new B4WorkError("VALIDATION", `Duplicate label name "${trimmed}"`);
        }
        const labelId = randomUUID();
        newLabelIdByNorm.set(norm, labelId);
        preparedLabels.push({ id: labelId, name: trimmed, color: lbl.color });
      }
    }

    // Validate optional custom fields before creating anything
    const preparedFields = input.fields ?? [];
    if (preparedFields.length > 0) {
      const globalFieldsMod = listEffectiveModules(ctx).find(
        (m) => m.manifest.id === "custom_fields",
      );
      if (!globalFieldsMod || globalFieldsMod.globalMode === "disabled") {
        ctx.assertModuleEnabled("custom_fields", null);
      }
      const seenFieldLabels = new Set<string>();
      for (const field of preparedFields) {
        const norm = field.label.trim().toLowerCase();
        if (seenFieldLabels.has(norm)) {
          throw new B4WorkError("VALIDATION", `Duplicate field name "${field.label.trim()}"`);
        }
        seenFieldLabels.add(norm);
      }
    }

    // Validate optional templates (resolving labelNames against new Space labels + active global labels)
    const builtTemplates: SpaceItemTemplate[] = [];
    if (input.templates && input.templates.length > 0) {
      if (input.templates.length > MAX_SPACE_ITEM_TEMPLATES) {
        throw new B4WorkError(
          "VALIDATION",
          `A Space can have at most ${MAX_SPACE_ITEM_TEMPLATES} item templates`,
        );
      }
      const globalLabels = listLabels(ctx, { spaceId: null });
      const globalLabelIdByNorm = new Map(
        globalLabels.map((l) => [normalizeLabelName(l.name), l.id]),
      );
      const seenTemplateNames = new Set<string>();
      for (const tpl of input.templates) {
        const normName = tpl.name.trim().toLowerCase();
        if (seenTemplateNames.has(normName)) {
          throw new B4WorkError("VALIDATION", `Duplicate template name "${tpl.name.trim()}"`);
        }
        seenTemplateNames.add(normName);
        const labelIds: string[] = [];
        for (const rawName of tpl.labelNames ?? []) {
          const norm = normalizeLabelName(rawName);
          const resolvedId = newLabelIdByNorm.get(norm) ?? globalLabelIdByNorm.get(norm);
          if (!resolvedId) {
            throw new B4WorkError(
              "VALIDATION",
              `Template "${tpl.name}": there is no label called "${rawName}"`,
            );
          }
          if (!labelIds.includes(resolvedId)) labelIds.push(resolvedId);
        }
        builtTemplates.push(
          SpaceItemTemplateSchema.parse({
            id: `tpl_${randomUUID().slice(0, 12)}`,
            name: tpl.name,
            title: tpl.title,
            description: uncheckChecklistBoxes(tpl.description ?? ""),
            priority: tpl.priority ?? "none",
            labelIds,
            subtasks: tpl.subtasks ?? [],
          }),
        );
      }
    }

    // Validate optional agent instructions & project target date
    // When targetDate is supplied on Space creation, it promotes the auto-created default list
    // into a tracked Project instead of storing a duplicate Space-level targetDate.
    const shouldCreateDefaultList = options.skipDefaultList !== true;
    const settings: Record<string, unknown> =
      targetDate !== null && !shouldCreateDefaultList ? { targetDate } : {};
    if (input.instructions !== undefined) {
      const checked = SpaceAgentInstructionsSchema.parse(input.instructions);
      const cleaned = checked.replace(/\r\n?/g, "\n").trim();
      if (cleaned) settings.agentInstructions = cleaned;
    }
    if (builtTemplates.length > 0) {
      settings.itemTemplates = builtTemplates;
    }

    const hasExtras =
      shouldCreateDefaultList || preparedLabels.length > 0 || preparedFields.length > 0;
    const batchOpts: MutationOptions = hasExtras
      ? { ...options, batchId: options.batchId ?? randomUUID() }
      : options;

    ctx.conn.db
      .prepare(
        `INSERT INTO spaces
          (id, slug, name, description, icon, color, template, repo_path, position, settings_json, version, archived_at, deleted_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, NULL, ?, ?)`,
      )
      .run(
        id,
        slug,
        input.name,
        description,
        icon,
        color,
        templateKey,
        repoPath,
        position,
        JSON.stringify(settings),
        now,
        now,
      );

    const statuses: Status[] = statusSpecs.map((spec, idx) => {
      const statusId = randomUUID();
      ctx.conn.db
        .prepare(
          `INSERT INTO statuses (id, space_id, "group", name, color, position, is_default)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(statusId, id, spec.group, spec.name, spec.color, idx, spec.isDefault ? 1 : 0);
      return {
        id: statusId,
        spaceId: id,
        group: spec.group,
        name: spec.name,
        color: spec.color,
        position: idx,
        isDefault: spec.isDefault,
      };
    });

    ctx.markOnboardingCompleted();

    const space: Space = {
      id,
      slug,
      name: input.name,
      description,
      icon,
      color,
      template: templateKey,
      repoPath,
      position,
      settings,
      version: 1,
      archivedAt: null,
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    ctx.recordEvent({
      options: batchOpts,
      action: "space.created",
      entityType: "space",
      entityId: id,
      summary: `Created the Space "${space.name}"`,
      patchBefore: null,
      patchAfter: space as unknown as Record<string, unknown>,
    });

    const createdProjects: BootstrapSpaceProject[] = [];
    if (shouldCreateDefaultList) {
      const defaultList = createProject(
        ctx,
        {
          spaceId: id,
          name: DEFAULT_LIST_NAME,
          color: space.color,
          kind: targetDate !== null ? "project" : "list",
          ...(targetDate !== null ? { targetDate } : {}),
        },
        { ...batchOpts, humanApproved: true },
      );
      createdProjects.push({
        id: defaultList.id,
        spaceId: defaultList.spaceId,
        slug: defaultList.slug,
        name: defaultList.name,
        description: defaultList.description,
        color: defaultList.color,
        kind: defaultList.kind,
        status: defaultList.status,
        targetDate: defaultList.targetDate,
        position: defaultList.position,
        version: defaultList.version,
        archivedAt: defaultList.archivedAt,
        openItems: 0,
        doneItems: 0,
        totalItems: 0,
        inProgressItems: 0,
      });
    }

    for (const lbl of preparedLabels) {
      createLabel(
        ctx,
        { spaceId: id, name: lbl.name, color: lbl.color },
        { ...batchOpts, explicitId: lbl.id },
      );
    }

    const fieldDefinitions: FieldDefinition[] = [];
    if (preparedFields.length > 0) {
      if (!ctx.isModuleEnabled("custom_fields", id)) {
        setModuleConfig(ctx, "custom_fields", { spaceId: id, enabled: true }, batchOpts);
      }
      for (const field of preparedFields) {
        fieldDefinitions.push(
          createFieldDefinition(
            ctx,
            { spaceId: id, label: field.label, type: field.type, options: field.options },
            batchOpts,
          ),
        );
      }
    }

    return {
      space,
      statuses,
      modules: ctx.listEffectiveModules(id),
      fieldDefinitions,
      projects: createdProjects,
      itemCount: 0,
      doneItemCount: 0,
    };
  });
}

/** What is kept of a setting, or null when it goes away. */
function readSetting(key: string, value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (key === "agentInstructions") return String(value).replace(/\r\n?/g, "\n").trim() || null;
  const parseSetting = <T>(schema: { parse: (input: unknown) => T }): T => {
    try {
      return schema.parse(value);
    } catch (err) {
      if (err instanceof ZodError) {
        throw new ZodRealError(
          err.issues.map((issue) => ({ ...issue, path: ["settings", key, ...issue.path] })),
        );
      }
      throw err;
    }
  };
  if (key === "itemTemplates") return parseSetting(SpaceItemTemplatesArraySchema);
  if (key === "requests") return parseSetting(RequestFieldsSchema);
  if (key === "savedViews") return parseSetting(SpaceSavedViewsArraySchema);
  if (key === "targetDate") return parseSetting(DateKeySchema);
  if (key === "leftAsItIsOn") return parseSetting(DateKeySchema);
  if (key === "subtaskStatuses") return parseSetting(SubtaskStatusesModeSchema);
  return value;
}

/**
 * The settings that differ, each on its own, so that one of them can be undone after another one
 * was changed. Null stands for a setting that isn't there.
 */
export function changedSettings(
  was: Record<string, unknown>,
  is: Record<string, unknown>,
): { before: Record<string, unknown>; after: Record<string, unknown> } | null {
  const before: Record<string, unknown> = {};
  const after: Record<string, unknown> = {};
  for (const key of Object.keys({ ...was, ...is })) {
    if (deepEqual(was[key] ?? null, is[key] ?? null)) continue;
    before[key] = was[key] ?? null;
    after[key] = is[key] ?? null;
  }
  return Object.keys(after).length > 0 ? { before, after } : null;
}

export function updateSpace(
  ctx: CoreContext,
  id: string,
  patch: UpdateSpaceInput,
  options: MutationOptions = {},
): Space {
  return ctx.conn.transaction(() => {
    const existing = getSpace(ctx, id);
    if (!existing) throw new B4WorkError("NOT_FOUND", `Space not found: ${id}`);

    assertStillVersion({ title: existing.name, version: existing.version }, patch.expectedVersion);

    const patchBefore: Record<string, unknown> = {};
    const patchAfter: Record<string, unknown> = {};

    if (patch.name !== undefined && patch.name !== existing.name) {
      patchBefore.name = existing.name;
      patchAfter.name = patch.name;
    }
    if (patch.description !== undefined && patch.description !== existing.description) {
      patchBefore.description = existing.description;
      patchAfter.description = patch.description;
    }
    if (patch.icon !== undefined && patch.icon !== existing.icon) {
      patchBefore.icon = existing.icon;
      patchAfter.icon = patch.icon;
    }
    if (patch.color !== undefined && patch.color !== existing.color) {
      patchBefore.color = existing.color;
      patchAfter.color = patch.color;
    }
    if (patch.repoPath !== undefined) {
      if (options.actor?.type === "agent") {
        throw new B4WorkError("FORBIDDEN", "Agents can't change the project folder of a Space");
      }
      if (patch.repoPath !== existing.repoPath) {
        patchBefore.repoPath = existing.repoPath;
        patchAfter.repoPath = patch.repoPath;
      }
    }
    if (patch.archivedAt !== undefined) {
      if (options.actor?.type === "agent" && !options.humanApproved) {
        throw new B4WorkError("FORBIDDEN", "Only a human user can archive or unarchive a Space");
      }
      if (patch.archivedAt !== existing.archivedAt) {
        patchBefore.archivedAt = existing.archivedAt;
        patchAfter.archivedAt = patch.archivedAt;
      }
    }
    if (patch.settings !== undefined || patch.targetDate !== undefined) {
      if (patch.settings !== undefined && options.actor?.type === "agent") {
        if (!options.humanApproved) {
          throw new B4WorkError(
            "FORBIDDEN",
            "Agents cannot modify Space settings or item templates",
          );
        }
        const disallowedKeys = Object.keys(patch.settings).filter(
          (k) => k !== "agentInstructions" && k !== "itemTemplates",
        );
        if (disallowedKeys.length > 0) {
          throw new B4WorkError("FORBIDDEN", "Agents cannot modify these Space settings");
        }
      }
      if (
        patch.targetDate !== undefined &&
        options.actor?.type === "agent" &&
        !options.humanApproved
      ) {
        throw new B4WorkError("FORBIDDEN", "Agents cannot change Space target dates directly");
      }
      const mergedSettingsInput: Record<string, unknown> = {
        ...(patch.settings ?? {}),
        ...(patch.targetDate !== undefined ? { targetDate: patch.targetDate } : {}),
      };
      const parsedSettingsPatch = SpaceSettingsPatchSchema.parse(mergedSettingsInput);
      if (
        Object.hasOwn(parsedSettingsPatch, "targetDate") &&
        parsedSettingsPatch.targetDate !== null &&
        parsedSettingsPatch.targetDate !== undefined &&
        !isProjectSpace(existing)
      ) {
        throw new B4WorkError("VALIDATION", "Only project Spaces can have a target date.");
      }
      const next = Object.entries(parsedSettingsPatch).map(([key, value]) => [
        key,
        readSetting(key, value),
      ]);
      const changes = changedSettings(existing.settings, {
        ...existing.settings,
        ...Object.fromEntries(next),
      });
      if (changes) {
        patchBefore.settings = changes.before;
        patchAfter.settings = changes.after;
      }
    }

    if (Object.keys(patchAfter).length === 0) {
      return existing;
    }

    const isArchiving =
      typeof patchAfter.archivedAt === "string" && patchAfter.archivedAt.length > 0;
    const linkedActiveFocus = isArchiving ? findActiveFocusSessionsForSpace(ctx, id) : [];
    const batchId =
      linkedActiveFocus.length > 0 ? (options.batchId ?? randomUUID()) : (options.batchId ?? null);
    const effectiveOpts: MutationOptions = batchId ? { ...options, batchId } : options;
    if (linkedActiveFocus.length > 0) {
      unlinkActiveFocusSessionsForSpace(ctx, id, effectiveOpts, linkedActiveFocus);
    }

    const updated = applySpaceFieldMap(ctx, existing, patchAfter);
    const changedKeys = Object.keys(patchAfter);
    const settingsAfterRec =
      changedKeys.length === 1 &&
      changedKeys[0] === "settings" &&
      patchAfter.settings &&
      typeof patchAfter.settings === "object"
        ? (patchAfter.settings as Record<string, unknown>)
        : null;
    const onlyLeftAsItIs =
      settingsAfterRec !== null &&
      Object.keys(settingsAfterRec).length === 1 &&
      typeof settingsAfterRec.leftAsItIsOn === "string";
    const summary =
      changedKeys.length === 1 && changedKeys[0] === "archivedAt"
        ? updated.archivedAt !== null
          ? `Archived the Space "${updated.name}"`
          : `Unarchived the Space "${updated.name}"`
        : onlyLeftAsItIs
          ? `Left "${updated.name}" as it is`
          : `Updated the Space "${updated.name}"`;

    ctx.recordEvent({
      options: effectiveOpts,
      action: "space.updated",
      entityType: "space",
      entityId: id,
      summary,
      patchBefore,
      patchAfter,
    });

    return updated;
  });
}

export function reorderSpaces(
  ctx: CoreContext,
  input: ReorderSpacesInput,
  options: MutationOptions = {},
): Space[] {
  if (options.actor && options.actor.type !== "user") {
    throw new B4WorkError("FORBIDDEN", "Only a human user can reorder Spaces");
  }
  const seen = new Set<string>();
  for (const id of input.spaceIds) {
    if (seen.has(id)) {
      throw new B4WorkError("VALIDATION", `Duplicate Space ID in reorder list: ${id}`);
    }
    seen.add(id);
  }

  return ctx.conn.transaction(() => {
    const allSpaces = listSpaces(ctx);
    const byId = new Map(allSpaces.map((sp) => [sp.id, sp]));
    for (const id of input.spaceIds) {
      const sp = byId.get(id);
      if (!sp) throw new B4WorkError("NOT_FOUND", `Space not found: ${id}`);
      if (sp.archivedAt !== null) {
        throw new B4WorkError("VALIDATION", `Cannot reorder archived Space "${sp.name}"`);
      }
    }

    const activeIds = allSpaces.filter((sp) => sp.archivedAt === null).map((sp) => sp.id);
    const orderedActiveIds = [...input.spaceIds, ...activeIds.filter((id) => !seen.has(id))];

    // Assign dense slots 0..N-1 keeping archived Spaces at their current slot index so
    // unarchiving a Space later returns it near where it lived without disturbing active drags.
    let activeCursor = 0;
    const nextOrder = allSpaces.map((sp) => {
      if (sp.archivedAt !== null) return sp.id;
      const nextId = orderedActiveIds[activeCursor] ?? sp.id;
      activeCursor += 1;
      return nextId;
    });

    const positionsBefore: Record<string, number> = {};
    const positionsAfter: Record<string, number> = {};
    for (let slot = 0; slot < nextOrder.length; slot += 1) {
      const id = nextOrder[slot] as string;
      const current = byId.get(id) as Space;
      if (current.position !== slot) {
        positionsBefore[id] = current.position;
        positionsAfter[id] = slot;
      }
    }

    const changedIds = Object.keys(positionsAfter);
    if (changedIds.length === 0) {
      return listSpaces(ctx, { includeArchived: false });
    }

    const now = ctx.nowIso();
    const stmt = ctx.conn.db.prepare(
      "UPDATE spaces SET position = ?, version = version + 1, updated_at = ? WHERE id = ?",
    );
    for (const id of changedIds) {
      stmt.run(positionsAfter[id] as number, now, id);
    }

    const movedSpace =
      input.movedSpaceId && Object.hasOwn(positionsAfter, input.movedSpaceId)
        ? byId.get(input.movedSpaceId)
        : undefined;
    const summary = movedSpace ? `Moved the Space "${movedSpace.name}"` : "Reordered Spaces";

    ctx.recordEvent({
      options,
      action: "spaces.reordered",
      entityType: "spaces",
      entityId: "order",
      summary,
      patchBefore: { positions: positionsBefore },
      patchAfter: { positions: positionsAfter },
    });

    return listSpaces(ctx, { includeArchived: false });
  });
}

export function applySpacesOrderPatchReverse(
  ctx: CoreContext,
  patchBefore: Record<string, unknown> | null,
  patchAfter: Record<string, unknown> | null,
): void {
  const beforePos =
    patchBefore?.positions && typeof patchBefore.positions === "object"
      ? (patchBefore.positions as Record<string, unknown>)
      : null;
  const afterPos =
    patchAfter?.positions && typeof patchAfter.positions === "object"
      ? (patchAfter.positions as Record<string, unknown>)
      : null;
  if (!beforePos || !afterPos) {
    throw new B4WorkError(
      "VALIDATION",
      "Can't undo this: this Space order change was saved without the previous order.",
    );
  }

  const ids = Object.keys(beforePos);
  if (ids.length === 0) return;

  for (const id of ids) {
    const current = getSpaceRaw(ctx, id);
    if (!current || current.deletedAt !== null) {
      throw new B4WorkError(
        "CONFLICT",
        "Can't undo this: one of those Spaces is in the Trash. Restore it first.",
      );
    }
    const expectedAfter = afterPos[id];
    if (typeof expectedAfter === "number" && current.position !== expectedAfter) {
      throw new B4WorkError(
        "CONFLICT",
        "Can't undo this: the order of Spaces was changed again later. Undo that first.",
        { field: "position", entityTitle: current.name },
      );
    }
  }

  const now = ctx.nowIso();
  const stmt = ctx.conn.db.prepare(
    "UPDATE spaces SET position = ?, version = version + 1, updated_at = ? WHERE id = ?",
  );
  for (const id of ids) {
    const targetPos = beforePos[id];
    if (typeof targetPos === "number" && Number.isInteger(targetPos) && targetPos >= 0) {
      stmt.run(targetPos, now, id);
    }
  }
}

export function getSpaceDeleteInfo(ctx: CoreContext, id: string): SpaceDeleteInfo {
  const existing = getSpace(ctx, id);
  if (!existing) throw new B4WorkError("NOT_FOUND", `Space not found: ${id}`);

  const rows = ctx.conn.db
    .prepare(
      `SELECT
         i.space_id AS item_space_id,
         dest.name AS item_space_name,
         COUNT(p.id) AS page_count,
         COUNT(DISTINCT i.id) AS item_count
       FROM pages p
       JOIN items i ON i.id = p.linked_item_id
       LEFT JOIN spaces dest ON dest.id = i.space_id
       WHERE p.space_id = ?
         AND p.deleted_at IS NULL
         AND i.deleted_at IS NULL
         AND i.space_id IS NOT p.space_id
         AND (i.space_id IS NULL OR dest.deleted_at IS NULL)
       GROUP BY i.space_id, dest.name
       ORDER BY page_count DESC`,
    )
    .all(id) as Array<{
    item_space_id: string | null;
    item_space_name: string | null;
    page_count: number;
    item_count: number;
  }>;

  const completedRow = ctx.conn.db
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM items
       WHERE space_id = ? AND deleted_at IS NULL AND completed_at IS NOT NULL`,
    )
    .get(id) as { cnt: number };
  const focusRow = ctx.conn.db
    .prepare(
      `SELECT COALESCE(SUM(f.actual_minutes), 0) AS minutes
       FROM focus_sessions f
       LEFT JOIN items i ON i.id = f.item_id AND i.deleted_at IS NULL
       WHERE f.deleted_at IS NULL
         AND f.status = 'completed'
         AND COALESCE(i.space_id, f.space_id) = ?`,
    )
    .get(id) as { minutes: number };

  return {
    externalLinkedPages: rows
      .map((row) => ({
        spaceId: row.item_space_id,
        spaceName: row.item_space_name,
        pageCount: Number(row.page_count),
        itemCount: Number(row.item_count),
      }))
      .sort(
        (a, b) =>
          b.pageCount - a.pageCount ||
          compareNames(a.spaceName ?? "", b.spaceName ?? "") ||
          ((a.spaceId ?? "") < (b.spaceId ?? "")
            ? -1
            : (a.spaceId ?? "") > (b.spaceId ?? "")
              ? 1
              : 0),
      ),
    completedItemsCount: Number(completedRow.cnt ?? 0),
    focusMinutes: Number(focusRow.minutes ?? 0),
  };
}

export function deleteSpace(ctx: CoreContext, id: string, options: MutationOptions = {}): void {
  ctx.conn.transaction(() => {
    const existing = getSpace(ctx, id);
    if (!existing) throw new B4WorkError("NOT_FOUND", `Space not found: ${id}`);

    const linkedActiveFocus = findActiveFocusSessionsForSpace(ctx, id);
    const batchId =
      linkedActiveFocus.length > 0 ? (options.batchId ?? randomUUID()) : (options.batchId ?? null);
    const effectiveOpts: MutationOptions = batchId ? { ...options, batchId } : options;
    if (linkedActiveFocus.length > 0) {
      unlinkActiveFocusSessionsForSpace(ctx, id, effectiveOpts, linkedActiveFocus);
    }

    // Soft-delete preserves items, statuses, and overrides — never dumps items into Intake!
    const deletedAt = ctx.nowIso();
    applySpaceFieldMap(ctx, existing, { deletedAt });

    // Clear deleted Space references from scheduled routine configs (e.g. GitHub sync target Space)
    const routineRows = ctx.conn.db
      .prepare("SELECT id, config_json FROM scheduled_routines")
      .all() as Array<{ id: string; config_json: string }>;
    for (const row of routineRows) {
      const config = safeJsonParse<Record<string, unknown>>(row.config_json, {});
      if (config.spaceId === id) {
        ctx.conn.db
          .prepare("UPDATE scheduled_routines SET config_json = ?, updated_at = ? WHERE id = ?")
          .run(JSON.stringify({ ...config, spaceId: null }), deletedAt, row.id);
      }
    }

    ctx.recordEvent({
      options: effectiveOpts,
      action: "space.deleted",
      entityType: "space",
      entityId: id,
      summary: `Deleted the Space "${existing.name}"`,
      patchBefore: { deletedAt: null },
      patchAfter: { deletedAt },
    });
  });
}

/** Settings are changed one by one: those that aren't mentioned stay, and null removes one. */
export function applySpaceFieldMap(
  ctx: CoreContext,
  existing: Space,
  fields: Record<string, unknown>,
): Space {
  const { settings, ...others } = fields as Partial<Space>;
  const updated: Space = {
    ...existing,
    ...others,
    settings: Object.fromEntries(
      Object.entries({ ...existing.settings, ...settings }).filter(([, value]) => value !== null),
    ),
    version: existing.version + 1,
    updatedAt: ctx.nowIso(),
  };

  ctx.conn.db
    .prepare(
      `UPDATE spaces
       SET name = ?, description = ?, icon = ?, color = ?, repo_path = ?,
           position = ?, settings_json = ?, archived_at = ?, deleted_at = ?, version = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(
      updated.name,
      updated.description,
      updated.icon,
      updated.color,
      updated.repoPath,
      updated.position,
      JSON.stringify(updated.settings),
      updated.archivedAt,
      updated.deletedAt,
      updated.version,
      updated.updatedAt,
      updated.id,
    );

  return updated;
}

// ---------------------------------------------------------------------------
// Reusable Space Item Templates (Stored in spaces.settings.itemTemplates)
// ---------------------------------------------------------------------------

export function parseSpaceItemTemplates(settings: Record<string, unknown>): SpaceItemTemplate[] {
  const raw = settings.itemTemplates;
  if (!Array.isArray(raw)) return [];
  const parsed: SpaceItemTemplate[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const res = SpaceItemTemplateSchema.safeParse(entry);
    if (!res.success) continue;
    if (seen.has(res.data.id)) continue;
    seen.add(res.data.id);
    parsed.push(res.data);
    if (parsed.length >= MAX_SPACE_ITEM_TEMPLATES) break;
  }
  return parsed;
}

export function listSpaceItemTemplates(ctx: CoreContext, spaceId: string): SpaceItemTemplate[] {
  const space = getSpace(ctx, spaceId);
  if (!space) throw new B4WorkError("NOT_FOUND", `Space not found: ${spaceId}`);
  return parseSpaceItemTemplates(space.settings);
}

export function createSpaceItemTemplate(
  ctx: CoreContext,
  input: CreateSpaceItemTemplateInput,
  options: MutationOptions = {},
): { template: SpaceItemTemplate; space: Space } {
  if (options.actor?.type === "agent" && !options.humanApproved) {
    throw new B4WorkError("FORBIDDEN", "Only a human user may create Space item templates");
  }
  return ctx.conn.transaction(() => {
    const space = getSpace(ctx, input.spaceId);
    if (!space) throw new B4WorkError("NOT_FOUND", `Space not found: ${input.spaceId}`);
    const existing = parseSpaceItemTemplates(space.settings);
    if (existing.length >= MAX_SPACE_ITEM_TEMPLATES) {
      throw new B4WorkError(
        "VALIDATION",
        `A Space can have at most ${MAX_SPACE_ITEM_TEMPLATES} item templates`,
      );
    }
    const labelIds =
      input.labelIds && input.labelIds.length > 0
        ? validateLabelIdsForSpace(ctx, input.labelIds, space.id)
        : [];
    const template = SpaceItemTemplateSchema.parse({
      id: `tpl_${randomUUID().slice(0, 12)}`,
      name: input.name,
      title: input.title,
      description: uncheckChecklistBoxes(input.description ?? ""),
      priority: input.priority ?? "none",
      labelIds,
      subtasks: input.subtasks ?? [],
    });
    const next = [...existing, template];
    const updatedSpace = updateSpace(ctx, space.id, { settings: { itemTemplates: next } }, options);
    return { template, space: updatedSpace };
  });
}

export function updateSpaceItemTemplate(
  ctx: CoreContext,
  input: UpdateSpaceItemTemplateInput,
  options: MutationOptions = {},
): { template: SpaceItemTemplate; space: Space } {
  if (options.actor?.type === "agent" && !options.humanApproved) {
    throw new B4WorkError("FORBIDDEN", "Only a human user may update Space item templates");
  }
  return ctx.conn.transaction(() => {
    const space = getSpace(ctx, input.spaceId);
    if (!space) throw new B4WorkError("NOT_FOUND", `Space not found: ${input.spaceId}`);
    const existing = parseSpaceItemTemplates(space.settings);
    const idx = existing.findIndex((t) => t.id === input.templateId);
    if (idx === -1) {
      throw new B4WorkError("NOT_FOUND", `Item template not found: ${input.templateId}`);
    }
    const prev = existing[idx] as SpaceItemTemplate;
    const labelIds =
      input.labelIds !== undefined
        ? validateLabelIdsForSpace(ctx, input.labelIds, space.id)
        : prev.labelIds;
    const updatedTemplate = SpaceItemTemplateSchema.parse({
      ...prev,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.description !== undefined
        ? { description: uncheckChecklistBoxes(input.description) }
        : {}),
      ...(input.priority !== undefined ? { priority: input.priority } : {}),
      labelIds,
      ...(input.subtasks !== undefined ? { subtasks: input.subtasks } : {}),
    });
    const next = existing.map((t, i) => (i === idx ? updatedTemplate : t));
    const updatedSpace = updateSpace(ctx, space.id, { settings: { itemTemplates: next } }, options);
    return { template: updatedTemplate, space: updatedSpace };
  });
}

export function deleteSpaceItemTemplate(
  ctx: CoreContext,
  spaceId: string,
  templateId: string,
  options: MutationOptions = {},
): { deleted: true; space: Space } {
  if (options.actor?.type === "agent" && !options.humanApproved) {
    throw new B4WorkError("FORBIDDEN", "Only a human user may delete Space item templates");
  }
  return ctx.conn.transaction(() => {
    const space = getSpace(ctx, spaceId);
    if (!space) throw new B4WorkError("NOT_FOUND", `Space not found: ${spaceId}`);
    const existing = parseSpaceItemTemplates(space.settings);
    if (!existing.some((t) => t.id === templateId)) {
      throw new B4WorkError("NOT_FOUND", `Item template not found: ${templateId}`);
    }
    const next = existing.filter((t) => t.id !== templateId);
    const updatedSpace = updateSpace(ctx, space.id, { settings: { itemTemplates: next } }, options);
    return { deleted: true, space: updatedSpace };
  });
}

// ---------------------------------------------------------------------------
// Typed Custom Field Definitions (Per Space)
// ---------------------------------------------------------------------------

export function listFieldDefinitions(ctx: CoreContext, spaceId: string): FieldDefinition[] {
  const rows = ctx.conn.db
    .prepare(
      `SELECT * FROM field_definitions WHERE space_id = ? AND deleted_at IS NULL
       ORDER BY position ASC, rowid ASC`,
    )
    .all(spaceId) as unknown as FieldDefinitionRow[];
  return rows.map(mapFieldDefinitionRow);
}

/** Active and soft-deleted custom fields of a Space (used by History, Space moves, and key checks). */
export function listAllFieldDefinitions(ctx: CoreContext, spaceId: string): FieldDefinition[] {
  const rows = ctx.conn.db
    .prepare(
      `SELECT * FROM field_definitions WHERE space_id = ?
       ORDER BY (deleted_at IS NULL) DESC, COALESCE(deleted_at, updated_at) DESC, rowid DESC`,
    )
    .all(spaceId) as unknown as FieldDefinitionRow[];
  return rows.map(mapFieldDefinitionRow);
}

export function getFieldDefinitionRaw(ctx: CoreContext, id: string): FieldDefinition | null {
  const row = ctx.conn.db
    .prepare("SELECT * FROM field_definitions WHERE id = ?")
    .get(id) as unknown as FieldDefinitionRow | undefined;
  return row ? mapFieldDefinitionRow(row) : null;
}

export function getFieldDefinition(ctx: CoreContext, id: string): FieldDefinition | null {
  const def = getFieldDefinitionRaw(ctx, id);
  return def && def.deletedAt === null ? def : null;
}

function assertNewFieldName(label: string, others: readonly FieldDefinition[]): void {
  const same = others.find((other) => other.label.toLowerCase() === label.toLowerCase());
  if (same) throw new B4WorkError("CONFLICT", `There is already a field "${same.label}"`);
}

/** Every custom field key ever used in this Space: active, soft-deleted, or still on any item (incl. archived & Trash). */
export function collectUsedFieldKeys(ctx: CoreContext, spaceId: string): Set<string> {
  const used = new Set<string>();
  const defRows = ctx.conn.db
    .prepare("SELECT key FROM field_definitions WHERE space_id = ?")
    .all(spaceId) as Array<{ key: string }>;
  for (const row of defRows) used.add(row.key);

  const itemKeyRows = ctx.conn.db
    .prepare(
      `SELECT DISTINCT jf.key AS field_key
       FROM items i, json_each(i.fields_json) jf
       WHERE i.space_id = ?
         AND i.fields_json != '{}'
         AND json_valid(i.fields_json)
         AND json_type(i.fields_json) = 'object'
         AND jf.type != 'null'`,
    )
    .all(spaceId) as Array<{ field_key: string }>;
  for (const row of itemKeyRows) {
    if (!isStashedFieldKey(row.field_key)) used.add(row.field_key);
  }
  return used;
}

function hasAsciiAlnum(label: string): boolean {
  const cleaned = label
    .normalize("NFKD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
  return cleaned.length > 0;
}

/** Picks a valid FieldKeySchema key for `label` that does not appear in `usedKeys`. */
export function allocateFreeFieldKey(label: string, usedKeys: ReadonlySet<string>): string {
  const ascii = hasAsciiAlnum(label);
  let candidate = deriveFieldKey(label);
  if (!usedKeys.has(candidate)) return candidate;
  if (!ascii) {
    for (let tries = 0; tries < 64; tries += 1) {
      candidate = randomFieldKey();
      if (!usedKeys.has(candidate)) return candidate;
    }
  }
  const base = candidate;
  for (let n = 2; ; n += 1) {
    const tail = `_${n}`;
    const trimmed = base.slice(0, Math.max(1, 40 - tail.length)).replace(/_+$/, "");
    const next = `${trimmed}${tail}`;
    if (!usedKeys.has(next)) return next;
  }
}

/** A field keeps its key when it gets another name, and deleted keys are never handed to a different field. */
export function freeFieldKey(ctx: CoreContext, spaceId: string, label: string): string {
  return allocateFreeFieldKey(label, collectUsedFieldKeys(ctx, spaceId));
}

function countNonDeletedItemsByFieldKey(ctx: CoreContext, spaceId: string): Map<string, number> {
  const rows = ctx.conn.db
    .prepare(
      `SELECT jf.key AS field_key, COUNT(DISTINCT i.id) AS cnt
       FROM items i, json_each(i.fields_json) jf
       WHERE i.space_id = ?
         AND i.deleted_at IS NULL
         AND i.fields_json != '{}'
         AND json_valid(i.fields_json)
         AND json_type(i.fields_json) = 'object'
         AND jf.type != 'null'
         AND NOT (jf.type = 'text' AND TRIM(jf.value) = '')
       GROUP BY jf.key`,
    )
    .all(spaceId) as Array<{ field_key: string; cnt: number }>;
  return new Map(rows.map((r) => [r.field_key, Number(r.cnt)]));
}

/** Soft-deleted fields whose keys are currently unused by any active field, with their live item counts. */
export function listDeletedFieldDefinitionsWithCounts(
  ctx: CoreContext,
  spaceId: string,
): DeletedFieldDefinitionSummary[] {
  if (!getSpace(ctx, spaceId)) {
    throw new B4WorkError("NOT_FOUND", `Space not found: ${spaceId}`);
  }
  const activeKeys = new Set(listFieldDefinitions(ctx, spaceId).map((f) => f.key));
  const deletedRows = ctx.conn.db
    .prepare(
      `SELECT * FROM field_definitions
       WHERE space_id = ? AND deleted_at IS NOT NULL
       ORDER BY deleted_at DESC, updated_at DESC, rowid DESC`,
    )
    .all(spaceId) as unknown as FieldDefinitionRow[];
  if (deletedRows.length === 0) return [];

  const countsByKey = countNonDeletedItemsByFieldKey(ctx, spaceId);
  const seenKeys = new Set<string>();
  const summaries: DeletedFieldDefinitionSummary[] = [];
  for (const row of deletedRows) {
    if (activeKeys.has(row.key) || seenKeys.has(row.key)) continue;
    seenKeys.add(row.key);
    summaries.push({
      id: row.id,
      key: row.key,
      label: row.label,
      type: row.type as FieldType,
      itemCount: countsByKey.get(row.key) ?? 0,
    });
  }
  return summaries;
}

/**
 * Finds the key of a soft-deleted field with the exact same name (case-insensitive) and type
 * whose key is currently free, so re-adding the same field brings its existing item values back.
 */
export function findReusableDeletedFieldKey(
  ctx: CoreContext,
  spaceId: string,
  label: string,
  type: FieldType,
  activeKeys: ReadonlySet<string>,
): string | null {
  const wanted = label.trim().toLowerCase();
  const rows = ctx.conn.db
    .prepare(
      `SELECT key, label, type FROM field_definitions
       WHERE space_id = ? AND deleted_at IS NOT NULL
       ORDER BY deleted_at DESC, updated_at DESC, rowid DESC`,
    )
    .all(spaceId) as Array<{ key: string; label: string; type: string }>;
  const candidates = rows.filter(
    (row) =>
      row.type === type && row.label.trim().toLowerCase() === wanted && !activeKeys.has(row.key),
  );
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0]?.key ?? null;
  const counts = countNonDeletedItemsByFieldKey(ctx, spaceId);
  const withValues = candidates.find((c) => (counts.get(c.key) ?? 0) > 0);
  return withValues?.key ?? candidates[0]?.key ?? null;
}

export function createFieldDefinition(
  ctx: CoreContext,
  input: CreateFieldDefinitionInput,
  options: MutationOptions = {},
): FieldDefinition {
  ctx.assertModuleEnabled("custom_fields", input.spaceId);

  return ctx.conn.transaction(() => {
    if (!getSpace(ctx, input.spaceId)) {
      throw new B4WorkError("NOT_FOUND", `Space not found: ${input.spaceId}`);
    }

    const others = listFieldDefinitions(ctx, input.spaceId);
    // An import knows the key, and two fields can have had the same name there
    if (!input.key) assertNewFieldName(input.label, others);
    const activeKeys = new Set(others.map((other) => other.key));
    const key =
      input.key ??
      findReusableDeletedFieldKey(ctx, input.spaceId, input.label, input.type, activeKeys) ??
      freeFieldKey(ctx, input.spaceId, input.label);
    const sameKey = others.find((other) => other.key === key);
    if (sameKey) {
      throw new B4WorkError("CONFLICT", `The field "${sameKey.label}" has the key "${key}"`);
    }

    const maxPos = (
      ctx.conn.db
        .prepare(
          "SELECT COALESCE(MAX(position), -1) AS pos FROM field_definitions WHERE space_id = ? AND deleted_at IS NULL",
        )
        .get(input.spaceId) as { pos: number }
    ).pos;

    const now = ctx.nowIso();
    const def: FieldDefinition = {
      id: randomUUID(),
      spaceId: input.spaceId,
      key,
      label: input.label,
      type: input.type,
      options: input.type === "select" ? (input.options ?? []) : [],
      position: maxPos + 1,
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    ctx.conn.db
      .prepare(
        `INSERT INTO field_definitions
          (id, space_id, key, label, type, options_json, position, deleted_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      )
      .run(
        def.id,
        def.spaceId,
        def.key,
        def.label,
        def.type,
        JSON.stringify(def.options),
        def.position,
        def.createdAt,
        def.updatedAt,
      );

    ctx.recordEvent({
      options,
      action: "field_def.created",
      entityType: "field_def",
      entityId: def.id,
      summary: `Added the field "${def.label}"`,
      patchBefore: null,
      patchAfter: def as unknown as Record<string, unknown>,
    });

    return def;
  });
}

export function updateFieldDefinition(
  ctx: CoreContext,
  id: string,
  patch: UpdateFieldDefinitionInput,
  options: MutationOptions = {},
): FieldDefinition {
  return ctx.conn.transaction(() => {
    const existing = getFieldDefinition(ctx, id);
    if (!existing) throw new B4WorkError("NOT_FOUND", `Field definition not found: ${id}`);
    ctx.assertModuleEnabled("custom_fields", existing.spaceId);

    const patchBefore: Record<string, unknown> = {};
    const patchAfter: Record<string, unknown> = {};

    const fields = listFieldDefinitions(ctx, existing.spaceId);
    if (patch.label !== undefined && patch.label !== existing.label) {
      assertNewFieldName(
        patch.label,
        fields.filter((other) => other.id !== id),
      );
      patchBefore.label = existing.label;
      patchAfter.label = patch.label;
    }
    if (patch.options !== undefined && !deepEqual(patch.options, existing.options)) {
      patchBefore.options = existing.options;
      patchAfter.options = patch.options;
    }
    const place = placeInList(ctx, "field_definitions", existing.spaceId, id);
    const position = Math.min(patch.position ?? place, fields.length - 1);
    if (position !== place) {
      patchBefore.position = place;
      patchAfter.position = position;
    }

    if (Object.keys(patchAfter).length === 0) {
      return existing;
    }

    const updated = applyFieldDefFieldMap(ctx, existing, patchAfter);
    const onlyMoved = Object.keys(patchAfter).every((key) => key === "position");

    ctx.recordEvent({
      options,
      action: "field_def.updated",
      entityType: "field_def",
      entityId: id,
      summary: `${onlyMoved ? "Moved" : "Updated"} the field "${updated.label}"`,
      patchBefore,
      patchAfter,
    });

    return updated;
  });
}

export function deleteFieldDefinition(
  ctx: CoreContext,
  id: string,
  options: MutationOptions = {},
): void {
  ctx.conn.transaction(() => {
    const existing = getFieldDefinition(ctx, id);
    if (!existing) throw new B4WorkError("NOT_FOUND", `Field definition not found: ${id}`);
    ctx.assertModuleEnabled("custom_fields", existing.spaceId);

    const deletedAt = ctx.nowIso();
    applyFieldDefFieldMap(ctx, existing, { deletedAt });

    ctx.recordEvent({
      options,
      action: "field_def.deleted",
      entityType: "field_def",
      entityId: id,
      summary: `Deleted the field "${existing.label}"`,
      patchBefore: { deletedAt: null },
      patchAfter: { deletedAt },
    });
  });
}

export function applyFieldDefFieldMap(
  ctx: CoreContext,
  existing: FieldDefinition,
  fields: Record<string, unknown>,
): FieldDefinition {
  const updated: FieldDefinition = {
    ...existing,
    ...(fields as Partial<FieldDefinition>),
    updatedAt: ctx.nowIso(),
  };

  ctx.conn.db
    .prepare(
      `UPDATE field_definitions
       SET key = ?, label = ?, options_json = ?, position = ?, deleted_at = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(
      updated.key,
      updated.label,
      JSON.stringify(updated.options),
      updated.position,
      updated.deletedAt,
      updated.updatedAt,
      updated.id,
    );

  // A field that comes back goes to its old place
  const isBack = existing.deletedAt !== null && updated.deletedAt === null;
  if (updated.position !== existing.position || isBack) {
    moveInList(ctx, "field_definitions", updated.spaceId, updated.id, updated.position);
  } else if (updated.deletedAt !== null) {
    closeGaps(ctx, "field_definitions", updated.spaceId);
  }

  return updated;
}

function generateUniqueSlug(ctx: CoreContext, name: string): string {
  const normalized = name
    .normalize("NFKD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const base = normalized || "space";
  let candidate = base;
  let suffix = 2;
  while (ctx.conn.db.prepare("SELECT 1 FROM spaces WHERE slug = ?").get(candidate)) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}

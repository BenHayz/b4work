import { randomUUID } from "node:crypto";
import {
  type BootstrapSpaceProject,
  type CreateProjectInput,
  DateKeySchema,
  diffDateKeys,
  generateOrderKeyBetween,
  generateOrderKeysBetween,
  getLocalDateKey,
  isDateKey,
  isProjectSpace,
  isValidOrderKey,
  mondayOf,
  PROJECT_UPCOMING_DAYS,
  type Project,
  type ProjectKind,
  ProjectSettingsPatchSchema,
  type ProjectSummary,
  type ProjectWithProgress,
  type QuietProject,
  type ReorderProjectsInput,
  readProjectLeftAsItIsOn,
  readSpaceLeftAsItIsOn,
  readSpaceTargetDate,
  type Space,
  shiftDateKey,
  type UpcomingProjectTarget,
  type UpdateProjectInput,
} from "@b4work/contracts";
import { compareNames } from "./collation.ts";
import type { AgentSpaceScope, CoreContext, MutationOptions } from "./context.ts";
import { assertStillVersion, B4WorkError } from "./errors.ts";
import { resolveEntityId } from "./ids.ts";
import { IS_OPEN_SQL, IS_TOP_LEVEL_SQL, ITEM_EFFECTIVE_END_DATE_SQL } from "./itemSql.ts";
import {
  deepEqual,
  mapProjectRow,
  mapSpaceRow,
  type ProjectRow,
  type SpaceRow,
} from "./mappers.ts";
import { listDoneItems } from "./metrics.ts";
import { getSample } from "./sample.ts";

/** A project is considered quiet in Weekly review once it has stood still for a week. */
export const QUIET_PROJECT_AFTER_DAYS = 7;

export interface SpaceProgressCounts {
  open: number;
  done: number;
  total: number;
  inProgress: number;
}

const ZERO_PROGRESS: SpaceProgressCounts = { open: 0, done: 0, total: 0, inProgress: 0 };

// ---------------------------------------------------------------------------
// First-Class Projects inside Spaces (CRUD & Live Progress)
// ---------------------------------------------------------------------------

export function getProjectRaw(ctx: CoreContext, id: string): Project | null {
  const row = ctx.conn.db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as unknown as
    | ProjectRow
    | undefined;
  return row ? mapProjectRow(row) : null;
}

export function getProject(ctx: CoreContext, id: string): Project | null {
  const project = getProjectRaw(ctx, id);
  if (!project || project.deletedAt !== null) return null;
  if (!ctx.getSpace(project.spaceId)) return null;
  return project;
}

export function getProjectBySlug(ctx: CoreContext, spaceId: string, slug: string): Project | null {
  const row = ctx.conn.db
    .prepare("SELECT * FROM projects WHERE space_id = ? AND slug = ? AND deleted_at IS NULL")
    .get(spaceId, slug) as unknown as ProjectRow | undefined;
  if (!row) return null;
  if (!ctx.getSpace(row.space_id)) return null;
  return mapProjectRow(row);
}

export interface ListProjectsOptions {
  includeArchived?: boolean;
  includeClosed?: boolean;
  kind?: ProjectKind;
}

/** Returns the default active List/Project for a Space (first active by position, or first non-deleted). */
export function getDefaultListForSpace(ctx: CoreContext, spaceId: string): Project | null {
  const row = ctx.conn.db
    .prepare(
      `SELECT * FROM projects
       WHERE space_id = ? AND deleted_at IS NULL
       ORDER BY (archived_at IS NOT NULL) ASC, position ASC, created_at ASC, rowid ASC
       LIMIT 1`,
    )
    .get(spaceId) as unknown as ProjectRow | undefined;
  return row ? mapProjectRow(row) : null;
}

/** Counts non-deleted, non-archived Lists/Projects currently active in a Space. */
export function countActiveListsInSpace(ctx: CoreContext, spaceId: string): number {
  const row = ctx.conn.db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM projects
       WHERE space_id = ? AND deleted_at IS NULL AND archived_at IS NULL`,
    )
    .get(spaceId) as { cnt: number } | undefined;
  return Number(row?.cnt ?? 0);
}

export function listProjects(
  ctx: CoreContext,
  spaceId: string,
  options: ListProjectsOptions = {},
): Project[] {
  if (!ctx.getSpace(spaceId)) {
    throw new B4WorkError("NOT_FOUND", `Space not found: ${spaceId}`);
  }
  const clauses = ["space_id = ?", "deleted_at IS NULL"];
  const params: string[] = [spaceId];
  if (options.includeArchived !== true) {
    clauses.push("archived_at IS NULL");
  }
  if (options.includeClosed === false) {
    clauses.push("(kind = 'list' OR status NOT IN ('done', 'canceled'))");
  }
  if (options.kind) {
    clauses.push("kind = ?");
    params.push(options.kind);
  }
  const rows = ctx.conn.db
    .prepare(
      `SELECT * FROM projects
       WHERE ${clauses.join(" AND ")}
       ORDER BY (archived_at IS NOT NULL) ASC, position ASC, created_at ASC, rowid ASC`,
    )
    .all(...params) as unknown as ProjectRow[];
  return rows.map(mapProjectRow);
}

export function listAllProjectsForExport(ctx: CoreContext): Project[] {
  const rows = ctx.conn.db
    .prepare(
      `SELECT p.*
       FROM projects p
       JOIN spaces s ON s.id = p.space_id
       WHERE p.deleted_at IS NULL AND s.deleted_at IS NULL
       ORDER BY s.position ASC, p.position ASC, p.created_at ASC`,
    )
    .all() as unknown as ProjectRow[];
  return rows.map(mapProjectRow);
}

/**
 * Top-level item progress for one or all Space Projects.
 * Completed items still count after archiving; canceled items and items archived while open don't.
 */
export function countProjectProgress(
  ctx: CoreContext,
  options: { spaceId?: string; projectId?: string } = {},
): Map<string, SpaceProgressCounts> {
  const clauses = [
    "i.deleted_at IS NULL",
    "i.project_id IS NOT NULL",
    "(i.archived_at IS NULL OR i.completed_at IS NOT NULL)",
    `(st."group" IS NULL OR st."group" != 'canceled')`,
    IS_TOP_LEVEL_SQL,
  ];
  const params: string[] = [];
  if (options.spaceId) {
    clauses.push("i.space_id = ?");
    params.push(options.spaceId);
  }
  if (options.projectId) {
    clauses.push("i.project_id = ?");
    params.push(options.projectId);
  }
  const rows = ctx.conn.db
    .prepare(
      `SELECT i.project_id,
              COALESCE(SUM(CASE WHEN i.archived_at IS NULL AND ${IS_OPEN_SQL} THEN 1 ELSE 0 END), 0) AS open_cnt,
              COALESCE(SUM(CASE WHEN i.completed_at IS NOT NULL OR st."group" = 'done' THEN 1 ELSE 0 END), 0) AS done_cnt,
              COALESCE(SUM(CASE WHEN i.archived_at IS NULL AND ${IS_OPEN_SQL} AND st."group" = 'in_progress' THEN 1 ELSE 0 END), 0) AS in_progress_cnt
       FROM items i
       LEFT JOIN items parent ON parent.id = i.parent_id
       LEFT JOIN statuses st ON st.id = i.status_id
       WHERE ${clauses.join(" AND ")}
       GROUP BY i.project_id`,
    )
    .all(...params) as Array<{
    project_id: string;
    open_cnt: number;
    done_cnt: number;
    in_progress_cnt: number;
  }>;

  return new Map(
    rows.map((row) => {
      const open = Number(row.open_cnt ?? 0);
      const done = Number(row.done_cnt ?? 0);
      return [
        row.project_id,
        {
          open,
          done,
          total: open + done,
          inProgress: Number(row.in_progress_cnt ?? 0),
        },
      ];
    }),
  );
}

export function listProjectsWithProgress(
  ctx: CoreContext,
  spaceId: string,
  options: ListProjectsOptions = {},
): ProjectWithProgress[] {
  const projects = listProjects(ctx, spaceId, options);
  if (projects.length === 0) return [];
  const progressByProject = countProjectProgress(ctx, { spaceId });

  const dueAfterByProject = new Map<string, number>();
  const targetByProject = new Map<string, string>();
  for (const project of projects) {
    if (project.kind === "project" && project.targetDate) {
      targetByProject.set(project.id, project.targetDate);
    }
  }
  if (targetByProject.size > 0) {
    const dueRows = ctx.conn.db
      .prepare(
        `SELECT COALESCE(i.project_id, parent.project_id) AS project_id, i.due_at
         FROM items i
         LEFT JOIN items parent ON parent.id = i.parent_id AND parent.deleted_at IS NULL
         LEFT JOIN statuses st ON st.id = i.status_id
         WHERE i.space_id = ?
           AND COALESCE(i.project_id, parent.project_id) IS NOT NULL
           AND i.deleted_at IS NULL
           AND i.archived_at IS NULL
           AND ${IS_OPEN_SQL}
           AND i.due_at IS NOT NULL`,
      )
      .all(spaceId) as Array<{ project_id: string; due_at: string }>;
    for (const row of dueRows) {
      const target = targetByProject.get(row.project_id);
      if (target && row.due_at.slice(0, 10) > target) {
        dueAfterByProject.set(row.project_id, (dueAfterByProject.get(row.project_id) ?? 0) + 1);
      }
    }
  }

  return projects.map((project) => {
    const counts = progressByProject.get(project.id) ?? ZERO_PROGRESS;
    const dueAfter = dueAfterByProject.get(project.id) ?? 0;
    return {
      project,
      openItems: counts.open,
      doneItems: counts.done,
      totalItems: counts.total,
      inProgressItems: counts.inProgress,
      ...(dueAfter > 0 ? { dueAfterTargetCount: dueAfter } : {}),
    };
  });
}

/** Batch-loads all non-deleted Projects with progress counts grouped by Space for bootstrap & `/api/spaces`. */
export function listBootstrapProjectsBySpace(
  ctx: CoreContext,
): Map<string, BootstrapSpaceProject[]> {
  const rows = ctx.conn.db
    .prepare(
      `SELECT p.*
       FROM projects p
       JOIN spaces s ON s.id = p.space_id
       WHERE p.deleted_at IS NULL AND s.deleted_at IS NULL
       ORDER BY p.space_id ASC, (p.archived_at IS NOT NULL) ASC, p.position ASC, p.created_at ASC, p.rowid ASC`,
    )
    .all() as unknown as ProjectRow[];
  const bySpace = new Map<string, BootstrapSpaceProject[]>();
  if (rows.length === 0) return bySpace;

  const progressByProject = countProjectProgress(ctx);
  for (const row of rows) {
    const project = mapProjectRow(row);
    const counts = progressByProject.get(project.id) ?? ZERO_PROGRESS;
    const entry: BootstrapSpaceProject = {
      id: project.id,
      spaceId: project.spaceId,
      slug: project.slug,
      name: project.name,
      description: project.description,
      color: project.color,
      kind: project.kind,
      status: project.status,
      targetDate: project.targetDate,
      position: project.position,
      version: project.version,
      archivedAt: project.archivedAt,
      openItems: counts.open,
      doneItems: counts.done,
      totalItems: counts.total,
      inProgressItems: counts.inProgress,
    };
    const list = bySpace.get(project.spaceId);
    if (list) list.push(entry);
    else bySpace.set(project.spaceId, [entry]);
  }
  return bySpace;
}

function generateUniqueProjectSlug(ctx: CoreContext, spaceId: string, name: string): string {
  const normalized = name
    .normalize("NFKD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const base = normalized || "project";
  let candidate = base;
  let suffix = 2;
  while (
    ctx.conn.db
      .prepare("SELECT 1 FROM projects WHERE space_id = ? AND slug = ?")
      .get(spaceId, candidate)
  ) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}

function assertNotArchivedSpaceForAgent(
  ctx: CoreContext,
  spaceId: string,
  options: MutationOptions,
): void {
  if (options.actor?.type !== "agent" || options.humanApproved) return;
  ctx.assertAgentsAllowedForAgent(spaceId);
  const space = ctx.getSpace(spaceId);
  if (space && space.archivedAt !== null) {
    throw new B4WorkError(
      "VALIDATION",
      `The Space "${space.name}" is archived. Unarchive it first.`,
    );
  }
}

export function createProject(
  ctx: CoreContext,
  input: CreateProjectInput,
  options: MutationOptions = {},
): Project {
  assertNotArchivedSpaceForAgent(ctx, input.spaceId, options);

  return ctx.conn.transaction(() => {
    const space = ctx.getSpace(input.spaceId);
    if (!space) {
      throw new B4WorkError("NOT_FOUND", `Space not found: ${input.spaceId}`);
    }
    if (input.targetDate !== undefined && input.targetDate !== null) {
      if (!DateKeySchema.safeParse(input.targetDate).success) {
        throw new B4WorkError(
          "VALIDATION",
          "Invalid target date. Use YYYY-MM-DD, such as 2027-03-01.",
        );
      }
    }

    const id = resolveEntityId(
      input.id,
      (candidate) => Boolean(getProjectRaw(ctx, candidate)),
      "project",
    );
    const now = ctx.nowIso();
    const slug = generateUniqueProjectSlug(ctx, space.id, input.name);

    if (input.position !== undefined && !isValidOrderKey(input.position)) {
      throw new B4WorkError("VALIDATION", "Invalid order key.");
    }
    let position = input.position;
    if (!position) {
      const lastPosRow = ctx.conn.db
        .prepare(
          `SELECT position FROM projects
           WHERE space_id = ? AND deleted_at IS NULL
           ORDER BY position DESC LIMIT 1`,
        )
        .get(space.id) as { position: string } | undefined;
      const lastPos = lastPosRow?.position ?? null;
      if (lastPos === null || isValidOrderKey(lastPos)) {
        try {
          position = generateOrderKeyBetween(lastPos, null);
        } catch {
          // Fall through to clean rebalance below
        }
      }
      if (!position) {
        const rows = ctx.conn.db
          .prepare(
            `SELECT id FROM projects
             WHERE space_id = ? AND deleted_at IS NULL
             ORDER BY (archived_at IS NOT NULL) ASC, position ASC, created_at ASC, rowid ASC`,
          )
          .all(space.id) as Array<{ id: string }>;
        const keys = generateOrderKeysBetween(null, null, rows.length + 1);
        const updatePos = ctx.conn.db.prepare("UPDATE projects SET position = ? WHERE id = ?");
        for (let i = 0; i < rows.length; i += 1) {
          updatePos.run(keys[i] as string, (rows[i] as { id: string }).id);
        }
        position = keys[rows.length] as string;
      }
    }

    const kind = input.kind ?? "project";
    const project: Project = {
      id,
      spaceId: space.id,
      slug,
      name: input.name.trim(),
      description: input.description ?? "",
      color: input.color ?? space.color,
      kind,
      status: input.status ?? "active",
      targetDate: input.targetDate ?? null,
      position,
      settings: {},
      version: 1,
      archivedAt: null,
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    ctx.conn.db
      .prepare(
        `INSERT INTO projects
          (id, space_id, slug, name, description, color, kind, status, target_date, position,
           settings_json, version, archived_at, deleted_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', 1, NULL, NULL, ?, ?)`,
      )
      .run(
        project.id,
        project.spaceId,
        project.slug,
        project.name,
        project.description,
        project.color,
        project.kind,
        project.status,
        project.targetDate,
        project.position,
        project.createdAt,
        project.updatedAt,
      );

    ctx.recordEvent({
      options,
      action: "project.created",
      entityType: "project",
      entityId: project.id,
      summary:
        project.kind === "list"
          ? `Created list "${project.name}"`
          : `Created project "${project.name}"`,
      patchBefore: null,
      patchAfter: project as unknown as Record<string, unknown>,
    });

    return project;
  });
}

function diffProjectSettings(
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

export function updateProject(
  ctx: CoreContext,
  id: string,
  patch: UpdateProjectInput,
  options: MutationOptions = {},
): Project {
  return ctx.conn.transaction(() => {
    const existing = getProject(ctx, id);
    if (!existing) {
      throw new B4WorkError("NOT_FOUND", `Project not found: ${id}`);
    }
    assertNotArchivedSpaceForAgent(ctx, existing.spaceId, options);
    assertStillVersion({ title: existing.name, version: existing.version }, patch.expectedVersion);

    const patchBefore: Record<string, unknown> = {};
    const patchAfter: Record<string, unknown> = {};

    if (patch.name !== undefined) {
      const trimmed = patch.name.trim();
      if (!trimmed) throw new B4WorkError("VALIDATION", "Project name can't be empty.");
      if (trimmed !== existing.name) {
        patchBefore.name = existing.name;
        patchAfter.name = trimmed;
      }
    }
    if (patch.description !== undefined && patch.description !== existing.description) {
      patchBefore.description = existing.description;
      patchAfter.description = patch.description;
    }
    if (patch.color !== undefined && patch.color !== existing.color) {
      patchBefore.color = existing.color;
      patchAfter.color = patch.color;
    }
    if (patch.kind !== undefined && patch.kind !== existing.kind) {
      patchBefore.kind = existing.kind;
      patchAfter.kind = patch.kind;
    }
    if (patch.status !== undefined && patch.status !== existing.status) {
      patchBefore.status = existing.status;
      patchAfter.status = patch.status;
    }
    if (patch.targetDate !== undefined) {
      if (patch.targetDate !== null && !DateKeySchema.safeParse(patch.targetDate).success) {
        throw new B4WorkError(
          "VALIDATION",
          "Invalid target date. Use YYYY-MM-DD, such as 2027-03-01.",
        );
      }
      if (patch.targetDate !== existing.targetDate) {
        patchBefore.targetDate = existing.targetDate;
        patchAfter.targetDate = patch.targetDate;
      }
    }
    if (patch.position !== undefined) {
      if (!isValidOrderKey(patch.position)) {
        throw new B4WorkError("VALIDATION", "Invalid order key.");
      }
      if (patch.position !== existing.position) {
        patchBefore.position = existing.position;
        patchAfter.position = patch.position;
      }
    }
    if (patch.archivedAt !== undefined) {
      if (options.actor?.type === "agent" && !options.humanApproved) {
        throw new B4WorkError("FORBIDDEN", "Only a human user can archive or unarchive a project");
      }
      if (patch.archivedAt !== existing.archivedAt) {
        if (
          existing.archivedAt === null &&
          patch.archivedAt !== null &&
          countActiveListsInSpace(ctx, existing.spaceId) <= 1
        ) {
          throw new B4WorkError(
            "VALIDATION",
            "A Space needs at least one active list. Archive the Space instead.",
          );
        }
        patchBefore.archivedAt = existing.archivedAt;
        patchAfter.archivedAt = patch.archivedAt;
      }
    }
    if (patch.settings !== undefined) {
      if (options.actor?.type === "agent" && !options.humanApproved) {
        throw new B4WorkError("FORBIDDEN", "Agents cannot modify project settings directly");
      }
      const parsed = ProjectSettingsPatchSchema.parse(patch.settings);
      const nextSettings: Record<string, unknown> = { ...existing.settings };
      for (const [key, value] of Object.entries(parsed)) {
        if (value === null || value === undefined) {
          delete nextSettings[key];
        } else {
          nextSettings[key] = value;
        }
      }
      const changes = diffProjectSettings(existing.settings, nextSettings);
      if (changes) {
        patchBefore.settings = changes.before;
        patchAfter.settings = changes.after;
      }
    }

    if (Object.keys(patchAfter).length === 0) {
      return existing;
    }

    const updated = applyProjectFieldMap(ctx, existing, patchAfter);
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
    const noun = updated.kind === "list" ? "list" : "project";
    const summary =
      changedKeys.length === 1 && changedKeys[0] === "kind"
        ? updated.kind === "project"
          ? `Turned "${updated.name}" into a project`
          : `Converted "${updated.name}" back to a list`
        : changedKeys.length === 1 && changedKeys[0] === "archivedAt"
          ? updated.archivedAt !== null
            ? `Archived ${noun} "${updated.name}"`
            : `Unarchived ${noun} "${updated.name}"`
          : onlyLeftAsItIs
            ? `Left "${updated.name}" as it is`
            : `Updated ${noun} "${updated.name}"`;

    ctx.recordEvent({
      options,
      action: "project.updated",
      entityType: "project",
      entityId: id,
      summary,
      patchBefore,
      patchAfter,
    });

    return updated;
  });
}

export function reorderProjects(
  ctx: CoreContext,
  input: ReorderProjectsInput,
  options: MutationOptions = {},
): Project[] {
  if (options.actor && options.actor.type !== "user") {
    throw new B4WorkError("FORBIDDEN", "Only a human user can reorder projects");
  }
  const space = ctx.getSpace(input.spaceId);
  if (!space) {
    throw new B4WorkError("NOT_FOUND", `Space not found: ${input.spaceId}`);
  }

  return ctx.conn.transaction(() => {
    const allProjects = listProjects(ctx, input.spaceId, { includeArchived: true });
    const byId = new Map(allProjects.map((p) => [p.id, p]));
    const seen = new Set<string>();
    for (const id of input.ids) {
      if (seen.has(id)) {
        throw new B4WorkError("VALIDATION", `Duplicate project ID in reorder list: ${id}`);
      }
      seen.add(id);
      if (!byId.has(id)) {
        throw new B4WorkError("NOT_FOUND", `Project not found in Space: ${id}`);
      }
    }

    const orderedIds = [
      ...input.ids,
      ...allProjects.map((p) => p.id).filter((id) => !seen.has(id)),
    ];
    const keys = generateOrderKeysBetween(null, null, orderedIds.length);
    const positionsBefore: Record<string, string> = {};
    const positionsAfter: Record<string, string> = {};

    for (let i = 0; i < orderedIds.length; i += 1) {
      const id = orderedIds[i] as string;
      const key = keys[i] as string;
      const existing = byId.get(id) as Project;
      if (existing.position !== key) {
        positionsBefore[id] = existing.position;
        positionsAfter[id] = key;
      }
    }

    const changedIds = Object.keys(positionsAfter);
    if (changedIds.length === 0) {
      return listProjects(ctx, input.spaceId, { includeArchived: true });
    }

    const now = ctx.nowIso();
    const stmt = ctx.conn.db.prepare(
      "UPDATE projects SET position = ?, version = version + 1, updated_at = ? WHERE id = ?",
    );
    for (const id of changedIds) {
      stmt.run(positionsAfter[id] as string, now, id);
    }

    ctx.recordEvent({
      options,
      action: "projects.reordered",
      entityType: "projects",
      entityId: input.spaceId,
      summary: `Reordered projects in ${space.name}`,
      patchBefore: { positions: positionsBefore },
      patchAfter: { positions: positionsAfter },
    });

    return listProjects(ctx, input.spaceId, { includeArchived: true });
  });
}

export function applyProjectsOrderPatchReverse(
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
      "Can't undo this because the previous project order wasn't saved.",
    );
  }
  const now = ctx.nowIso();
  const stmt = ctx.conn.db.prepare(
    "UPDATE projects SET position = ?, version = version + 1, updated_at = ? WHERE id = ?",
  );
  for (const [projectId, expectedAfter] of Object.entries(afterPos)) {
    const project = getProjectRaw(ctx, projectId);
    if (!project || project.deletedAt !== null) {
      throw new B4WorkError(
        "CONFLICT",
        "Can't undo this project order because one of the projects is in the Trash. Restore it first.",
      );
    }
    if (typeof expectedAfter === "string" && project.position !== expectedAfter) {
      throw new B4WorkError(
        "CONFLICT",
        `Can't undo this project order because “${project.name}” was moved again later.`,
      );
    }
  }
  for (const [projectId, prevPos] of Object.entries(beforePos)) {
    if (typeof prevPos === "string") {
      stmt.run(prevPos, now, projectId);
    }
  }
}

export function deleteProject(
  ctx: CoreContext,
  id: string,
  options: MutationOptions = {},
): {
  deleted: true;
  batchId: string;
  deletedItemIds: string[];
  detachedItemIds: string[];
  affectedItems: number;
} {
  return ctx.conn.transaction(() => {
    const existing = getProject(ctx, id);
    if (!existing) {
      throw new B4WorkError("NOT_FOUND", `Project not found: ${id}`);
    }
    assertNotArchivedSpaceForAgent(ctx, existing.spaceId, options);
    if (existing.archivedAt === null && countActiveListsInSpace(ctx, existing.spaceId) <= 1) {
      throw new B4WorkError(
        "VALIDATION",
        "A Space needs at least one list. Archive or delete the Space instead.",
      );
    }

    const batchId = options.batchId ?? randomUUID();
    const inBatch: MutationOptions = { ...options, batchId };

    // Soft-delete all active items (and their subtasks) in this list in one undoable batch.
    // Undo reverses in seq DESC order (restoring the list first, then its items); Trash restore
    // similarly restores the list together with the items deleted in this batch.
    const rows = ctx.conn.db
      .prepare(
        `SELECT id FROM items
         WHERE project_id = ? AND deleted_at IS NULL
         ORDER BY (parent_id IS NOT NULL) ASC, created_at ASC, id ASC`,
      )
      .all(id) as Array<{ id: string }>;
    const deletedItemIds: string[] = [];
    let affectedItems = 0;
    for (const row of rows) {
      if (!ctx.getItem(row.id)) continue;
      affectedItems += ctx.deleteItem(row.id, inBatch).deletedCount;
      deletedItemIds.push(row.id);
    }

    const deletedAt = ctx.nowIso();
    applyProjectFieldMap(ctx, existing, { deletedAt });
    const noun = existing.kind === "list" ? "list" : "project";
    ctx.recordEvent({
      options: inBatch,
      action: "project.deleted",
      entityType: "project",
      entityId: id,
      summary: `Deleted ${noun} "${existing.name}"`,
      patchBefore: { deletedAt: null },
      patchAfter: { deletedAt },
    });

    return { deleted: true, batchId, deletedItemIds, detachedItemIds: [], affectedItems };
  });
}

export function applyProjectFieldMap(
  ctx: CoreContext,
  existing: Project,
  fields: Record<string, unknown>,
): Project {
  let nextSettings = existing.settings;
  if ("settings" in fields && fields.settings && typeof fields.settings === "object") {
    nextSettings = { ...existing.settings };
    for (const [key, value] of Object.entries(fields.settings as Record<string, unknown>)) {
      if (value === null || value === undefined) {
        delete nextSettings[key];
      } else {
        nextSettings[key] = value;
      }
    }
  }

  const { settings: _omitSettings, ...restFields } = fields;
  const updated: Project = {
    ...existing,
    ...(restFields as Partial<Project>),
    settings: nextSettings,
    version: existing.version + 1,
    updatedAt: ctx.nowIso(),
  };

  ctx.conn.db
    .prepare(
      `UPDATE projects
       SET slug = ?, name = ?, description = ?, color = ?, kind = ?, status = ?, target_date = ?,
           position = ?, settings_json = ?, version = ?, archived_at = ?, deleted_at = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(
      updated.slug,
      updated.name,
      updated.description,
      updated.color,
      updated.kind,
      updated.status,
      updated.targetDate,
      updated.position,
      JSON.stringify(updated.settings),
      updated.version,
      updated.archivedAt,
      updated.deletedAt,
      updated.updatedAt,
      updated.id,
    );

  return updated;
}

// ---------------------------------------------------------------------------
// Space Progress & Cross-Space Projects Overview / Today / Weekly Review
// ---------------------------------------------------------------------------

/**
 * Top-level item progress for one or all Spaces.
 * Completed items still count after archiving; canceled items and items archived while open don't.
 */
export function countSpaceProgress(
  ctx: CoreContext,
  spaceId?: string,
): Map<string, SpaceProgressCounts> {
  const spaceClause = spaceId ? "AND i.space_id = ?" : "AND i.space_id IS NOT NULL";
  const rows = ctx.conn.db
    .prepare(
      `SELECT i.space_id,
              COALESCE(SUM(CASE WHEN i.archived_at IS NULL AND ${IS_OPEN_SQL} THEN 1 ELSE 0 END), 0) AS open_cnt,
              COALESCE(SUM(CASE WHEN i.completed_at IS NOT NULL OR st."group" = 'done' THEN 1 ELSE 0 END), 0) AS done_cnt,
              COALESCE(SUM(CASE WHEN i.archived_at IS NULL AND ${IS_OPEN_SQL} AND st."group" = 'in_progress' THEN 1 ELSE 0 END), 0) AS in_progress_cnt
       FROM items i
       LEFT JOIN items parent ON parent.id = i.parent_id
       LEFT JOIN statuses st ON st.id = i.status_id
       WHERE i.deleted_at IS NULL
         ${spaceClause}
         AND (i.archived_at IS NULL OR i.completed_at IS NOT NULL)
         AND (st."group" IS NULL OR st."group" != 'canceled')
         AND ${IS_TOP_LEVEL_SQL}
       GROUP BY i.space_id`,
    )
    .all(...(spaceId ? [spaceId] : [])) as Array<{
    space_id: string;
    open_cnt: number;
    done_cnt: number;
    in_progress_cnt: number;
  }>;

  return new Map(
    rows.map((row) => {
      const open = Number(row.open_cnt ?? 0);
      const done = Number(row.done_cnt ?? 0);
      return [
        row.space_id,
        {
          open,
          done,
          total: open + done,
          inProgress: Number(row.in_progress_cnt ?? 0),
        },
      ];
    }),
  );
}

function listActiveSpacesOrdered(ctx: CoreContext): Space[] {
  const rows = ctx.conn.db
    .prepare(
      `SELECT * FROM spaces
       WHERE deleted_at IS NULL AND archived_at IS NULL
       ORDER BY position ASC, created_at ASC, rowid ASC`,
    )
    .all() as unknown as SpaceRow[];
  return rows.map(mapSpaceRow);
}

function toLocalDateKeySafe(moment: string): string {
  const raw: unknown = moment;
  if (isDateKey(raw)) return raw;
  const parsed = new Date(moment);
  if (Number.isNaN(parsed.getTime())) return moment.slice(0, 10);
  return getLocalDateKey(parsed);
}

function isSpaceVisible(spaceId: string, agentSpaceScope?: AgentSpaceScope): boolean {
  if (!agentSpaceScope) return true;
  return agentSpaceScope.allowedSpaceIds.includes(spaceId);
}

function maxTimestamp(a: string | null | undefined, b: string | null | undefined): string | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return a >= b ? a : b;
}

/**
 * Batch-computes progress, target dates, next due items, recent completions, and last activity
 * across active project Spaces AND active Space Projects. Used by the all-projects overview,
 * Today, and Weekly review.
 */
export function listProjectsOverview(
  ctx: CoreContext,
  options: {
    dateKey?: string;
    includeAllSpaces?: boolean;
    agentSpaceScope?: AgentSpaceScope;
  } = {},
): ProjectSummary[] {
  const dateKey = options.dateKey ?? ctx.todayDateKey();
  const includeAllSpaces = options.includeAllSpaces === true;
  const visibleActiveSpaces = listActiveSpacesOrdered(ctx).filter((space) =>
    isSpaceVisible(space.id, options.agentSpaceScope),
  );
  if (visibleActiveSpaces.length === 0) return [];

  const spaceById = new Map(visibleActiveSpaces.map((s) => [s.id, s]));
  const orderBySpace = new Map(visibleActiveSpaces.map((s, idx) => [s.id, idx]));

  const summarySpaces = includeAllSpaces ? visibleActiveSpaces : [];
  const summarySpaceIds = new Set(summarySpaces.map((s) => s.id));

  // Active, non-archived open promoted Projects (`kind = 'project'`) across ALL visible active Spaces
  const openProjectRows = ctx.conn.db
    .prepare(
      `SELECT p.*
       FROM projects p
       JOIN spaces s ON s.id = p.space_id
       WHERE p.deleted_at IS NULL
         AND p.archived_at IS NULL
         AND p.kind = 'project'
         AND p.status NOT IN ('done', 'canceled')
         AND s.deleted_at IS NULL
         AND s.archived_at IS NULL
       ORDER BY s.position ASC, p.position ASC, p.created_at ASC`,
    )
    .all() as unknown as ProjectRow[];
  const activeSpaceProjects = openProjectRows
    .map(mapProjectRow)
    .filter((proj) => spaceById.has(proj.spaceId));

  if (summarySpaces.length === 0 && activeSpaceProjects.length === 0) return [];

  const projectIds = new Set(activeSpaceProjects.map((p) => p.id));
  const targetBySpace = new Map<string, string | null>(
    summarySpaces.map((s) => [s.id, isProjectSpace(s) ? readSpaceTargetDate(s.settings) : null]),
  );
  const targetByProject = new Map<string, string | null>(
    activeSpaceProjects.map((p) => [p.id, p.targetDate]),
  );

  const progressBySpace = countSpaceProgress(ctx);
  const progressByProject =
    activeSpaceProjects.length > 0
      ? countProjectProgress(ctx)
      : new Map<string, SpaceProgressCounts>();

  // Completions in the last 7 days (same source as Metrics & Space Overview, excluding sample work).
  const doneItemsLast7 = listDoneItems(ctx, {
    from: shiftDateKey(dateKey, -6),
    to: dateKey,
  });
  const doneLast7BySpace = new Map<string, number>();
  const doneLast7ByProject = new Map<string, number>();
  for (const item of doneItemsLast7) {
    if (item.spaceId && summarySpaceIds.has(item.spaceId)) {
      doneLast7BySpace.set(item.spaceId, (doneLast7BySpace.get(item.spaceId) ?? 0) + 1);
    }
  }
  if (activeSpaceProjects.length > 0 && doneItemsLast7.length > 0) {
    const doneProjectRows = ctx.conn.db
      .prepare(
        `SELECT i.id, COALESCE(i.project_id, parent.project_id) AS project_id
         FROM items i
         LEFT JOIN items parent ON parent.id = i.parent_id AND parent.deleted_at IS NULL
         WHERE COALESCE(i.project_id, parent.project_id) IS NOT NULL
           AND i.id IN (SELECT value FROM json_each(?))`,
      )
      .all(JSON.stringify(doneItemsLast7.map((it) => it.id))) as Array<{
      id: string;
      project_id: string;
    }>;
    for (const row of doneProjectRows) {
      if (!projectIds.has(row.project_id)) continue;
      doneLast7ByProject.set(row.project_id, (doneLast7ByProject.get(row.project_id) ?? 0) + 1);
    }
  }

  // Earliest due open item, overdue count, and due-after-target count per Space and per Project.
  const dueRows = ctx.conn.db
    .prepare(
      `SELECT i.id, i.space_id, COALESCE(i.project_id, parent.project_id) AS project_id, i.title, i.due_at, parent.title AS parent_title
       FROM items i
       LEFT JOIN items parent ON parent.id = i.parent_id AND parent.deleted_at IS NULL
       LEFT JOIN statuses st ON st.id = i.status_id
       WHERE i.space_id IS NOT NULL
         AND i.deleted_at IS NULL
         AND i.archived_at IS NULL
         AND ${IS_OPEN_SQL}
         AND i.due_at IS NOT NULL
       ORDER BY substr(i.due_at, 1, 10) ASC,
         CASE i.priority
           WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 4
         END,
         i.position ASC,
         i.id ASC`,
    )
    .all() as Array<{
    id: string;
    space_id: string;
    project_id: string | null;
    title: string;
    due_at: string;
    parent_title: string | null;
  }>;

  type NextDueRef = { itemId: string; title: string; dueAt: string; parentTitle?: string | null };
  const nextDueBySpace = new Map<string, NextDueRef>();
  const overdueBySpace = new Map<string, number>();
  const dueAfterTargetBySpace = new Map<string, number>();

  const nextDueByProject = new Map<string, NextDueRef>();
  const overdueByProject = new Map<string, number>();
  const dueAfterTargetByProject = new Map<string, number>();

  for (const row of dueRows) {
    const dueDay = row.due_at.slice(0, 10);
    const ref: NextDueRef = {
      itemId: row.id,
      title: row.title,
      dueAt: row.due_at,
      ...(row.parent_title ? { parentTitle: row.parent_title } : {}),
    };
    if (summarySpaceIds.has(row.space_id)) {
      if (!nextDueBySpace.has(row.space_id)) nextDueBySpace.set(row.space_id, ref);
      if (dueDay < dateKey) {
        overdueBySpace.set(row.space_id, (overdueBySpace.get(row.space_id) ?? 0) + 1);
      }
      const targetDate = targetBySpace.get(row.space_id) ?? null;
      if (targetDate && dueDay > targetDate) {
        dueAfterTargetBySpace.set(row.space_id, (dueAfterTargetBySpace.get(row.space_id) ?? 0) + 1);
      }
    }
    if (row.project_id && projectIds.has(row.project_id)) {
      if (!nextDueByProject.has(row.project_id)) nextDueByProject.set(row.project_id, ref);
      if (dueDay < dateKey) {
        overdueByProject.set(row.project_id, (overdueByProject.get(row.project_id) ?? 0) + 1);
      }
      const projTarget = targetByProject.get(row.project_id) ?? null;
      if (projTarget && dueDay > projTarget) {
        dueAfterTargetByProject.set(
          row.project_id,
          (dueAfterTargetByProject.get(row.project_id) ?? 0) + 1,
        );
      }
    }
  }

  // Open items (including subtasks) currently in progress in each Space / Project.
  const inProgressAnyRows = ctx.conn.db
    .prepare(
      `SELECT DISTINCT i.space_id, COALESCE(i.project_id, parent.project_id) AS project_id
       FROM items i
       LEFT JOIN items parent ON parent.id = i.parent_id AND parent.deleted_at IS NULL
       LEFT JOIN statuses st ON st.id = i.status_id
       WHERE i.space_id IS NOT NULL
         AND i.deleted_at IS NULL
         AND i.archived_at IS NULL
         AND ${IS_OPEN_SQL}
         AND st."group" = 'in_progress'`,
    )
    .all() as Array<{ space_id: string; project_id: string | null }>;
  const spacesWithAnyInProgress = new Set<string>();
  const projectsWithAnyInProgress = new Set<string>();
  for (const r of inProgressAnyRows) {
    spacesWithAnyInProgress.add(r.space_id);
    if (r.project_id) projectsWithAnyInProgress.add(r.project_id);
  }

  // Open items planned for this week (Monday onward) or future days.
  const weekMonday = mondayOf(dateKey);
  const plannedRows = ctx.conn.db
    .prepare(
      `SELECT DISTINCT i.space_id, COALESCE(i.project_id, parent.project_id) AS project_id
       FROM items i
       LEFT JOIN items parent ON parent.id = i.parent_id AND parent.deleted_at IS NULL
       LEFT JOIN statuses st ON st.id = i.status_id
       WHERE i.space_id IS NOT NULL
         AND i.deleted_at IS NULL
         AND i.archived_at IS NULL
         AND ${IS_OPEN_SQL}
         AND i.scheduled_for IS NOT NULL
         AND ${ITEM_EFFECTIVE_END_DATE_SQL} >= ?`,
    )
    .all(weekMonday) as Array<{ space_id: string; project_id: string | null }>;
  const spacesWithPlannedWork = new Set<string>();
  const projectsWithPlannedWork = new Set<string>();
  for (const r of plannedRows) {
    spacesWithPlannedWork.add(r.space_id);
    if (r.project_id) projectsWithPlannedWork.add(r.project_id);
  }

  // Last completed timestamp per Space and per Project (including archived completions).
  const lastDoneSpaceRows = ctx.conn.db
    .prepare(
      `SELECT i.space_id, MAX(i.completed_at) AS last_done_at
       FROM items i
       WHERE i.space_id IS NOT NULL
         AND i.deleted_at IS NULL
         AND i.completed_at IS NOT NULL
       GROUP BY i.space_id`,
    )
    .all() as Array<{ space_id: string; last_done_at: string | null }>;
  const lastDoneBySpace = new Map(lastDoneSpaceRows.map((r) => [r.space_id, r.last_done_at]));

  const lastDoneByProject = new Map<string, string | null>();
  if (activeSpaceProjects.length > 0) {
    const lastDoneProjRows = ctx.conn.db
      .prepare(
        `SELECT COALESCE(i.project_id, parent.project_id) AS project_id, MAX(i.completed_at) AS last_done_at
         FROM items i
         LEFT JOIN items parent ON parent.id = i.parent_id AND parent.deleted_at IS NULL
         WHERE COALESCE(i.project_id, parent.project_id) IS NOT NULL
           AND i.deleted_at IS NULL
           AND i.completed_at IS NOT NULL
         GROUP BY COALESCE(i.project_id, parent.project_id)`,
      )
      .all() as Array<{ project_id: string; last_done_at: string | null }>;
    for (const r of lastDoneProjRows) {
      lastDoneByProject.set(r.project_id, r.last_done_at);
    }
  }

  // Last real work activity per Space (items, comments, focus sessions, pages — never settings edits).
  const lastActivityBySpace = new Map<string, string>();
  const mergeSpaceActivity = (rows: Array<{ space_id: string; ts: string | null }>) => {
    for (const row of rows) {
      if (!row.ts || !summarySpaceIds.has(row.space_id)) continue;
      const merged = maxTimestamp(lastActivityBySpace.get(row.space_id), row.ts);
      if (merged) lastActivityBySpace.set(row.space_id, merged);
    }
  };
  mergeSpaceActivity(
    ctx.conn.db
      .prepare(
        `SELECT space_id, MAX(updated_at) AS ts
         FROM items
         WHERE space_id IS NOT NULL AND deleted_at IS NULL
         GROUP BY space_id`,
      )
      .all() as Array<{ space_id: string; ts: string | null }>,
  );
  mergeSpaceActivity(
    ctx.conn.db
      .prepare(
        `SELECT i.space_id, MAX(c.created_at) AS ts
         FROM item_comments c
         JOIN items i ON i.id = c.item_id
         WHERE i.space_id IS NOT NULL AND i.deleted_at IS NULL AND c.deleted_at IS NULL
         GROUP BY i.space_id`,
      )
      .all() as Array<{ space_id: string; ts: string | null }>,
  );
  mergeSpaceActivity(
    ctx.conn.db
      .prepare(
        `SELECT space_id, MAX(updated_at) AS ts
         FROM focus_sessions
         WHERE space_id IS NOT NULL AND deleted_at IS NULL
         GROUP BY space_id`,
      )
      .all() as Array<{ space_id: string; ts: string | null }>,
  );
  mergeSpaceActivity(
    ctx.conn.db
      .prepare(
        `SELECT space_id, MAX(updated_at) AS ts
         FROM pages
         WHERE space_id IS NOT NULL AND deleted_at IS NULL
         GROUP BY space_id`,
      )
      .all() as Array<{ space_id: string; ts: string | null }>,
  );

  // Last real work activity per Space Project (items, comments, item-linked focus sessions).
  const lastActivityByProject = new Map<string, string>();
  if (activeSpaceProjects.length > 0) {
    const mergeProjActivity = (rows: Array<{ project_id: string; ts: string | null }>) => {
      for (const row of rows) {
        if (!row.ts || !projectIds.has(row.project_id)) continue;
        const merged = maxTimestamp(lastActivityByProject.get(row.project_id), row.ts);
        if (merged) lastActivityByProject.set(row.project_id, merged);
      }
    };
    mergeProjActivity(
      ctx.conn.db
        .prepare(
          `SELECT COALESCE(i.project_id, parent.project_id) AS project_id, MAX(i.updated_at) AS ts
           FROM items i
           LEFT JOIN items parent ON parent.id = i.parent_id AND parent.deleted_at IS NULL
           WHERE COALESCE(i.project_id, parent.project_id) IS NOT NULL AND i.deleted_at IS NULL
           GROUP BY COALESCE(i.project_id, parent.project_id)`,
        )
        .all() as Array<{ project_id: string; ts: string | null }>,
    );
    mergeProjActivity(
      ctx.conn.db
        .prepare(
          `SELECT COALESCE(i.project_id, parent.project_id) AS project_id, MAX(c.created_at) AS ts
           FROM item_comments c
           JOIN items i ON i.id = c.item_id
           LEFT JOIN items parent ON parent.id = i.parent_id AND parent.deleted_at IS NULL
           WHERE COALESCE(i.project_id, parent.project_id) IS NOT NULL AND i.deleted_at IS NULL AND c.deleted_at IS NULL
           GROUP BY COALESCE(i.project_id, parent.project_id)`,
        )
        .all() as Array<{ project_id: string; ts: string | null }>,
    );
    mergeProjActivity(
      ctx.conn.db
        .prepare(
          `SELECT COALESCE(i.project_id, parent.project_id) AS project_id, MAX(f.updated_at) AS ts
           FROM focus_sessions f
           JOIN items i ON i.id = f.item_id
           LEFT JOIN items parent ON parent.id = i.parent_id AND parent.deleted_at IS NULL
           WHERE COALESCE(i.project_id, parent.project_id) IS NOT NULL AND i.deleted_at IS NULL AND f.deleted_at IS NULL
           GROUP BY COALESCE(i.project_id, parent.project_id)`,
        )
        .all() as Array<{ project_id: string; ts: string | null }>,
    );
  }

  const sampleSpaceId = getSample(ctx)?.spaceId ?? null;

  const summaries: ProjectSummary[] = summarySpaces.map((space) => {
    const isProject = isProjectSpace(space);
    const targetDate = targetBySpace.get(space.id) ?? null;
    const progress = progressBySpace.get(space.id) ?? ZERO_PROGRESS;
    const doneLast7Days = doneLast7BySpace.get(space.id) ?? 0;
    const hasPlannedWork = spacesWithPlannedWork.has(space.id);
    const lastActivityAt = lastActivityBySpace.get(space.id) ?? null;
    const lastDoneAt = lastDoneBySpace.get(space.id) ?? null;
    const createdOldEnough =
      diffDateKeys(toLocalDateKeySafe(space.createdAt), dateKey) >= QUIET_PROJECT_AFTER_DAYS;
    const activityOldEnough =
      lastActivityAt === null ||
      diffDateKeys(toLocalDateKeySafe(lastActivityAt), dateKey) >= QUIET_PROJECT_AFTER_DAYS;

    const isQuiet =
      isProject &&
      space.id !== sampleSpaceId &&
      progress.open > 0 &&
      progress.inProgress === 0 &&
      !spacesWithAnyInProgress.has(space.id) &&
      !hasPlannedWork &&
      doneLast7Days === 0 &&
      createdOldEnough &&
      activityOldEnough;

    return {
      space: {
        id: space.id,
        slug: space.slug,
        name: space.name,
        description: space.description,
        color: space.color,
        template: space.template,
      },
      isProject,
      targetDate,
      openItems: progress.open,
      doneItems: progress.done,
      totalItems: progress.total,
      inProgressItems: progress.inProgress,
      doneLast7Days,
      nextDue: nextDueBySpace.get(space.id) ?? null,
      overdueCount: overdueBySpace.get(space.id) ?? 0,
      dueAfterTargetCount: dueAfterTargetBySpace.get(space.id) ?? 0,
      lastActivityAt,
      lastDoneAt,
      hasPlannedWork,
      isQuiet,
    };
  });

  const orderByProject = new Map(activeSpaceProjects.map((p, idx) => [p.id, idx]));
  for (const project of activeSpaceProjects) {
    const space = spaceById.get(project.spaceId);
    if (!space) continue;
    const progress = progressByProject.get(project.id) ?? ZERO_PROGRESS;
    const doneLast7Days = doneLast7ByProject.get(project.id) ?? 0;
    const hasPlannedWork = projectsWithPlannedWork.has(project.id);
    const lastActivityAt = lastActivityByProject.get(project.id) ?? null;
    const lastDoneAt = lastDoneByProject.get(project.id) ?? null;
    const createdOldEnough =
      diffDateKeys(toLocalDateKeySafe(project.createdAt), dateKey) >= QUIET_PROJECT_AFTER_DAYS;
    const activityOldEnough =
      lastActivityAt === null ||
      diffDateKeys(toLocalDateKeySafe(lastActivityAt), dateKey) >= QUIET_PROJECT_AFTER_DAYS;

    // Paused projects are explicitly on hold and don't nag in Weekly review.
    const isQuiet =
      project.status !== "paused" &&
      project.spaceId !== sampleSpaceId &&
      progress.open > 0 &&
      progress.inProgress === 0 &&
      !projectsWithAnyInProgress.has(project.id) &&
      !hasPlannedWork &&
      doneLast7Days === 0 &&
      createdOldEnough &&
      activityOldEnough;

    summaries.push({
      space: {
        id: space.id,
        slug: space.slug,
        name: space.name,
        description: space.description,
        color: space.color,
        template: space.template,
      },
      project: {
        id: project.id,
        slug: project.slug,
        name: project.name,
        description: project.description,
        color: project.color,
        status: project.status,
      },
      isProject: true,
      targetDate: project.targetDate,
      openItems: progress.open,
      doneItems: progress.done,
      totalItems: progress.total,
      inProgressItems: progress.inProgress,
      doneLast7Days,
      nextDue: nextDueByProject.get(project.id) ?? null,
      overdueCount: overdueByProject.get(project.id) ?? 0,
      dueAfterTargetCount: dueAfterTargetByProject.get(project.id) ?? 0,
      lastActivityAt,
      lastDoneAt,
      hasPlannedWork,
      isQuiet,
    });
  }

  summaries.sort((a, b) => {
    const aHas = a.targetDate !== null ? 0 : 1;
    const bHas = b.targetDate !== null ? 0 : 1;
    if (aHas !== bHas) return aHas - bHas;
    if (a.targetDate && b.targetDate && a.targetDate !== b.targetDate) {
      return a.targetDate.localeCompare(b.targetDate);
    }
    const aSpacePos = orderBySpace.get(a.space.id) ?? 0;
    const bSpacePos = orderBySpace.get(b.space.id) ?? 0;
    if (aSpacePos !== bSpacePos) return aSpacePos - bSpacePos;
    const aIsChild = a.project ? 1 : 0;
    const bIsChild = b.project ? 1 : 0;
    if (aIsChild !== bIsChild) return aIsChild - bIsChild;
    if (a.project && b.project) {
      const aProjPos = orderByProject.get(a.project.id) ?? 0;
      const bProjPos = orderByProject.get(b.project.id) ?? 0;
      if (aProjPos !== bProjPos) return aProjPos - bProjPos;
      return (
        compareNames(a.project.name, b.project.name) || a.project.id.localeCompare(b.project.id)
      );
    }
    return compareNames(a.space.name, b.space.name) || a.space.id.localeCompare(b.space.id);
  });

  return summaries;
}

/**
 * Projects (both project Spaces and Space Projects) whose target date is within the next 7 days
 * (or already past while items remain open), surfaced calmly on Today.
 */
export function listUpcomingProjectTargets(
  ctx: CoreContext,
  dateKey: string,
  options: { agentSpaceScope?: AgentSpaceScope } = {},
): UpcomingProjectTarget[] {
  const horizon = shiftDateKey(dateKey, PROJECT_UPCOMING_DAYS);
  const projects = listProjectsOverview(ctx, {
    dateKey,
    includeAllSpaces: false,
    ...(options.agentSpaceScope ? { agentSpaceScope: options.agentSpaceScope } : {}),
  });
  return projects
    .filter(
      (project): project is ProjectSummary & { targetDate: string } =>
        project.targetDate !== null &&
        project.targetDate <= horizon &&
        (project.openItems > 0 || project.targetDate >= dateKey),
    )
    .map((entry) => ({
      spaceId: entry.space.id,
      spaceName: entry.space.name,
      spaceSlug: entry.space.slug,
      spaceColor: entry.space.color,
      ...(entry.project
        ? {
            projectId: entry.project.id,
            projectName: entry.project.name,
            projectSlug: entry.project.slug,
            projectColor: entry.project.color,
            projectStatus: entry.project.status,
          }
        : {}),
      targetDate: entry.targetDate,
      doneItems: entry.doneItems,
      totalItems: entry.totalItems,
      openItems: entry.openItems,
      dueAfterTargetCount: entry.dueAfterTargetCount,
    }));
}

/**
 * Project Spaces and open Space Projects with open work that have stood still for at least a week —
 * nothing in progress, nothing planned for this week or later, nothing finished in the last 7 days,
 * and not recently marked "Leave as is". Life areas and paused projects are excluded.
 */
export function listQuietProjects(
  ctx: CoreContext,
  todayKey: string,
  options: { agentSpaceScope?: AgentSpaceScope } = {},
): QuietProject[] {
  const spacesById = new Map(listActiveSpacesOrdered(ctx).map((space) => [space.id, space]));
  const projectsById = new Map<string, Project>();
  const projectRows = ctx.conn.db
    .prepare(
      `SELECT p.*
       FROM projects p
       JOIN spaces s ON s.id = p.space_id
       WHERE p.deleted_at IS NULL AND p.archived_at IS NULL
         AND s.deleted_at IS NULL AND s.archived_at IS NULL`,
    )
    .all() as unknown as ProjectRow[];
  for (const row of projectRows) {
    const p = mapProjectRow(row);
    projectsById.set(p.id, p);
  }

  const summaries = listProjectsOverview(ctx, {
    dateKey: todayKey,
    includeAllSpaces: false,
    ...(options.agentSpaceScope ? { agentSpaceScope: options.agentSpaceScope } : {}),
  });

  return summaries
    .filter((entry) => {
      if (!entry.isQuiet) return false;
      if (entry.project) {
        const proj = projectsById.get(entry.project.id);
        if (!proj) return false;
        const leftAsItIsOn = readProjectLeftAsItIsOn(proj.settings);
        if (leftAsItIsOn && diffDateKeys(leftAsItIsOn, todayKey) < QUIET_PROJECT_AFTER_DAYS) {
          return false;
        }
        return true;
      }
      const space = spacesById.get(entry.space.id);
      if (!space) return false;
      const leftAsItIsOn = readSpaceLeftAsItIsOn(space.settings);
      if (leftAsItIsOn && diffDateKeys(leftAsItIsOn, todayKey) < QUIET_PROJECT_AFTER_DAYS) {
        return false;
      }
      return true;
    })
    .map((entry) => ({
      spaceId: entry.space.id,
      spaceName: entry.space.name,
      spaceSlug: entry.space.slug,
      spaceColor: entry.space.color,
      ...(entry.project
        ? {
            projectId: entry.project.id,
            projectName: entry.project.name,
            projectSlug: entry.project.slug,
            projectColor: entry.project.color,
            projectStatus: entry.project.status,
          }
        : {}),
      openItems: entry.openItems,
      doneItems: entry.doneItems,
      totalItems: entry.totalItems,
      targetDate: entry.targetDate,
      lastDoneAt: entry.lastDoneAt,
      lastActivityAt: entry.lastActivityAt,
    }))
    .sort((a, b) => {
      const aSince =
        a.lastActivityAt ??
        (a.projectId
          ? projectsById.get(a.projectId)?.createdAt
          : spacesById.get(a.spaceId)?.createdAt) ??
        "";
      const bSince =
        b.lastActivityAt ??
        (b.projectId
          ? projectsById.get(b.projectId)?.createdAt
          : spacesById.get(b.spaceId)?.createdAt) ??
        "";
      if (aSince !== bSince) return aSince.localeCompare(bSince);
      const aTarget = a.targetDate ?? "9999-12-31";
      const bTarget = b.targetDate ?? "9999-12-31";
      if (aTarget !== bTarget) return aTarget.localeCompare(bTarget);
      const aLabel = a.projectName ?? a.spaceName;
      const bLabel = b.projectName ?? b.spaceName;
      return (
        compareNames(aLabel, bLabel) ||
        (a.projectId ?? a.spaceId).localeCompare(b.projectId ?? b.spaceId)
      );
    });
}

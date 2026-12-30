import {
  DateKeySchema,
  getLocalDateKey,
  type Item,
  type ItemPriority,
  ItemPrioritySchema,
  PROJECT_STATUS_LABELS,
  type Project,
  type ProjectKind,
  ProjectKindSchema,
  type ProjectStatus,
  ProjectStatusSchema,
  type SpaceWithMeta,
  type SubtaskCount,
} from "@b4work/contracts";
import { STATUS_KINDS } from "@b4work/contracts/statuses";
import { countOf } from "@b4work/contracts/words";
import {
  type CliApi,
  type CliConnectionArgs,
  findProjectInSpaces,
  findSpaceId,
  runWithCliApi,
  toJson,
} from "./cliApi.ts";
import { describeItemInList } from "./cliItems.ts";
import { isNamed, notFound } from "./mcp/names.ts";

export interface ProjectCommandArgs extends CliConnectionArgs {
  action: "add" | "edit" | "archive" | "unarchive" | "delete";
  target: string;
  space?: string;
  name?: string;
  kind?: string;
  asList?: boolean;
  promote?: boolean;
  demote?: boolean;
  description?: string;
  status?: string;
  targetDate?: string;
  clearTargetDate?: boolean;
  color?: string;
  unarchive?: boolean;
  json?: boolean;
}

export interface ListCommandArgs extends CliConnectionArgs {
  space?: string;
  project?: string;
  status?: string;
  priority?: string;
  waitingOn?: string;
  done?: boolean;
  all?: boolean;
  limit?: number;
  json?: boolean;
}

export interface EditCommandArgs extends CliConnectionArgs {
  idOrPrefix: string;
  title?: string;
  space?: string;
  project?: string;
  clearProject?: boolean;
  clearParent?: boolean;
  promoteSubtasks?: boolean;
  status?: string;
  priority?: string;
  today?: boolean;
  scheduledFor?: string;
  clearScheduled?: boolean;
  dueOn?: string;
  clearDue?: boolean;
  json?: boolean;
}

function parseProjectKind(raw: string): ProjectKind {
  const parsed = ProjectKindSchema.safeParse(raw.trim().toLowerCase());
  if (!parsed.success) {
    throw new Error(`Invalid --kind "${raw}". Use list or project.`);
  }
  return parsed.data;
}

function parseProjectStatus(raw: string): ProjectStatus {
  const parsed = ProjectStatusSchema.safeParse(raw.trim().toLowerCase());
  if (!parsed.success) {
    throw new Error(`Invalid --status "${raw}". Use planned, active, paused, done, or canceled.`);
  }
  return parsed.data;
}

function parseCalendarDate(raw: string, flagName: string): string {
  const trimmed = raw.trim();
  if (!DateKeySchema.safeParse(trimmed).success) {
    throw new Error(`Invalid ${flagName} "${raw}". Expected YYYY-MM-DD.`);
  }
  const [y = 0, m = 0, d = 0] = trimmed.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw new Error(`Invalid ${flagName} "${raw}". Expected a valid calendar date (YYYY-MM-DD).`);
  }
  return trimmed;
}

function parsePriority(raw: string): ItemPriority {
  const lower = raw.trim().toLowerCase();
  if (lower === "p1") return "urgent";
  if (lower === "p2") return "high";
  if (lower === "p3" || lower === "med") return "medium";
  if (lower === "p4") return "low";
  const parsed = ItemPrioritySchema.safeParse(lower);
  if (!parsed.success) {
    throw new Error(`Invalid --priority "${raw}". Use none, low, medium, high, urgent, or p1..p4.`);
  }
  return parsed.data;
}

async function resolveItemByIdOrPrefix(api: CliApi, rawId: string): Promise<Item> {
  const trimmed = rawId.trim();
  if (!trimmed) throw new Error("Give an item ID.");
  if (trimmed.length >= 16) {
    try {
      const res = await api.get<{ item: Item }>(`/api/items/${encodeURIComponent(trimmed)}`);
      return res.item;
    } catch {
      // Fall through to prefix search
    }
  }
  const res = await api.get<{ items: Item[] }>("/api/items", {
    idPrefix: trimmed,
    includeCompleted: "true",
    includeArchived: "true",
    limit: "10",
  });
  if (res.items.length === 1 && res.items[0]) return res.items[0];
  if (res.items.length > 1) {
    throw new Error(`Multiple items start with "${trimmed}". Give more characters of the ID.`);
  }
  throw new Error(`Item not found: ${trimmed}`);
}

/** `b4work project add|edit|archive|unarchive|delete` */
export function runProjectCommand(args: ProjectCommandArgs): Promise<number> {
  return runWithCliApi(args, async (api) => {
    const { spaces } = await api.get<{ spaces: SpaceWithMeta[] }>("/api/spaces");

    if (args.action === "add") {
      if (!args.space) {
        throw new Error('Say which Space owns this list or project, such as: --space "Workshop"');
      }
      const spaceId = findSpaceId(spaces, args.space);
      const spaceName = spaces.find(({ space }) => space.id === spaceId)?.space.name ?? args.space;
      const body: Record<string, unknown> = { name: args.target };
      if (args.kind !== undefined) {
        body.kind = parseProjectKind(args.kind);
      } else if (args.asList) {
        body.kind = "list";
      }
      if (args.description !== undefined) body.description = args.description;
      if (args.status !== undefined) body.status = parseProjectStatus(args.status);
      if (args.targetDate !== undefined) {
        body.targetDate = parseCalendarDate(args.targetDate, "--target-date");
      }
      if (args.color !== undefined) body.color = args.color;
      const { project } = await api.post<{ project: Project }>(
        `/api/spaces/${spaceId}/projects`,
        body,
      );
      if (args.json) return toJson({ source: api.source, project });
      const noun = project.kind === "list" ? "list" : "project";
      const parts = [spaceName];
      if (project.kind === "project") {
        parts.push(PROJECT_STATUS_LABELS[project.status]);
        if (project.targetDate) parts.push(`target ${project.targetDate}`);
      }
      return `Added ${noun} [${project.id.slice(0, 6)}] "${project.name}" [${parts.join(" · ")}]\n`;
    }

    const spaceId = args.space ? findSpaceId(spaces, args.space) : undefined;
    const found = findProjectInSpaces(spaces, args.target, spaceId);
    const spaceName =
      spaces.find(({ space }) => space.id === found.spaceId)?.space.name ?? found.spaceId;

    if (args.action === "delete") {
      const result = await api.delete<{ deleted: boolean; affectedItems?: number }>(
        `/api/projects/${found.id}`,
      );
      if (args.json) return toJson({ source: api.source, project: found, ...result });
      const noun = found.kind === "list" ? "list" : "project";
      const moved =
        result.affectedItems && result.affectedItems > 0
          ? ` (${countOf(result.affectedItems, "item")} moved to trash)`
          : "";
      return `Deleted ${noun} "${found.name}" from ${spaceName}${moved}\n`;
    }

    if (args.action === "archive" || args.action === "unarchive") {
      const shouldUnarchive = args.action === "unarchive" || Boolean(args.unarchive);
      const { project } = await api.patch<{ project: Project }>(`/api/projects/${found.id}`, {
        archivedAt: shouldUnarchive ? null : new Date().toISOString(),
      });
      if (args.json) return toJson({ source: api.source, project });
      const noun = project.kind === "list" ? "list" : "project";
      return `${shouldUnarchive ? "Unarchived" : "Archived"} ${noun} "${project.name}" (${spaceName})\n`;
    }

    // edit
    if (args.targetDate !== undefined && args.clearTargetDate) {
      throw new Error("Use either --target-date or --clear-target-date, not both.");
    }
    if (args.promote && args.demote) {
      throw new Error("Use either --promote or --demote, not both.");
    }
    const patch: Record<string, unknown> = {};
    if (args.name !== undefined) patch.name = args.name;
    if (args.kind !== undefined) {
      patch.kind = parseProjectKind(args.kind);
    } else if (args.promote) {
      patch.kind = "project";
    } else if (args.demote) {
      patch.kind = "list";
    }
    if (args.description !== undefined) patch.description = args.description;
    if (args.status !== undefined) patch.status = parseProjectStatus(args.status);
    if (args.targetDate !== undefined) {
      patch.targetDate = parseCalendarDate(args.targetDate, "--target-date");
    } else if (args.clearTargetDate) {
      patch.targetDate = null;
    }
    if (args.color !== undefined) patch.color = args.color;
    if (Object.keys(patch).length === 0) {
      throw new Error(
        "Say what to change, such as --name, --promote, --demote, --status, --target-date, --clear-target-date, --description, or --color.",
      );
    }
    const { project } = await api.patch<{ project: Project }>(`/api/projects/${found.id}`, patch);
    if (args.json) return toJson({ source: api.source, project });
    const noun = project.kind === "list" ? "list" : "project";
    const parts = [spaceName];
    if (project.kind === "project") {
      parts.push(PROJECT_STATUS_LABELS[project.status]);
      if (project.targetDate) parts.push(`target ${project.targetDate}`);
    }
    return `Updated ${noun} [${project.id.slice(0, 6)}] "${project.name}" [${parts.join(" · ")}]\n`;
  });
}

/** `b4work list` */
export function runListCommand(args: ListCommandArgs): Promise<number> {
  return runWithCliApi(args, async (api) => {
    const { spaces } = await api.get<{ spaces: SpaceWithMeta[] }>("/api/spaces");
    const spaceById = new Map(spaces.map((entry) => [entry.space.id, entry]));
    const projectById = new Map(
      spaces.flatMap((entry) => (entry.projects ?? []).map((p) => [p.id, p] as const)),
    );

    let spaceIdParam: string | undefined;
    let resolvedSpace: SpaceWithMeta | undefined;
    if (args.space !== undefined) {
      if (args.space.trim().toLowerCase() === "none") {
        spaceIdParam = "null";
      } else {
        const sid = findSpaceId(spaces, args.space);
        spaceIdParam = sid;
        resolvedSpace = spaceById.get(sid);
      }
    }

    let projectIdParam: string | undefined;
    let resolvedProjectName: string | undefined;
    if (args.project !== undefined) {
      const trimmed = args.project.trim();
      if (trimmed.toLowerCase() === "none") {
        projectIdParam = "none";
        resolvedProjectName = "No project";
      } else {
        if (spaceIdParam === "null") {
          throw new Error(
            "Items without a Space cannot belong to a project. Leave out --space none.",
          );
        }
        const project = findProjectInSpaces(spaces, trimmed, resolvedSpace?.space.id);
        projectIdParam = project.id;
        resolvedProjectName = project.name;
        if (!resolvedSpace) {
          resolvedSpace = spaceById.get(project.spaceId);
          spaceIdParam = project.spaceId;
        }
      }
    }

    let statusIdParam: string | undefined;
    let statusGroupParam: string | undefined;
    let statusIncludesClosed = false;
    if (args.status !== undefined) {
      const wanted = args.status.trim();
      const kind = STATUS_KINDS.find((k) => isNamed(k.group, wanted) || isNamed(k.name, wanted));
      if (kind) {
        statusGroupParam = kind.group;
      } else {
        const candidates = (resolvedSpace ? [resolvedSpace] : spaces).flatMap((s) => s.statuses);
        const matched = candidates.filter((s) => isNamed(s.name, wanted));
        if (matched.length === 0) {
          throw notFound(
            "status",
            wanted,
            candidates.map((s) => s.name),
            resolvedSpace ? ` in ${resolvedSpace.space.name}` : "",
          );
        }
        statusIdParam = matched.map((s) => s.id).join(",");
        if (matched.some((s) => s.group === "done" || s.group === "canceled")) {
          statusIncludesClosed = true;
        }
      }
    }

    if (args.done && !statusIdParam && !statusGroupParam) {
      statusGroupParam = "done";
    }

    const priorityParam = args.priority ? parsePriority(args.priority) : undefined;
    const onlyClosed =
      Boolean(args.done) ||
      statusIncludesClosed ||
      statusGroupParam === "done" ||
      statusGroupParam === "canceled";
    const includeCompleted = onlyClosed || args.all ? "true" : "false";

    const response = await api.get<{
      items: Item[];
      total: number;
      subtaskCounts?: Record<string, SubtaskCount>;
      activeBlockerCounts?: Record<string, number>;
      activeBlockingCounts?: Record<string, number>;
    }>("/api/items", {
      spaceId: spaceIdParam,
      projectId: projectIdParam,
      statusId: statusIdParam,
      statusGroup: statusGroupParam,
      priority: priorityParam,
      waitingOn: args.waitingOn,
      includeCompleted,
      ...(onlyClosed ? {} : { openFirst: "true" }),
      limit: String(args.limit ?? 50),
    });

    const items =
      args.done && statusIdParam
        ? response.items.filter((item) => item.completedAt !== null)
        : response.items;
    const totalCount = args.done && statusIdParam ? items.length : response.total;

    if (args.json) {
      return toJson({
        source: api.source,
        total: totalCount,
        items,
      });
    }

    const todayKey = getLocalDateKey(new Date());
    const scopeParts = [
      resolvedSpace?.space.name ?? (spaceIdParam === "null" ? "No Space" : null),
      resolvedProjectName,
    ].filter((part): part is string => Boolean(part));
    const heading =
      scopeParts.length > 0
        ? `Items in ${scopeParts.join(" / ")} (${totalCount})`
        : `Items (${totalCount})`;
    if (items.length === 0) {
      return `${heading}\n  (none)\n`;
    }
    const lines = [heading];
    for (const item of items) {
      const spaceName =
        !resolvedSpace && item.spaceId ? spaceById.get(item.spaceId)?.space.name : undefined;
      const projectName =
        !projectIdParam && item.projectId ? projectById.get(item.projectId)?.name : undefined;
      lines.push(
        ...describeItemInList(item, {
          todayKey,
          spaceName,
          projectName,
          subtaskCounts: response.subtaskCounts,
          activeBlockerCounts: response.activeBlockerCounts,
          activeBlockingCounts: response.activeBlockingCounts,
        }),
      );
    }
    if (totalCount > items.length) {
      lines.push(`  … and ${totalCount - items.length} more`);
    }
    return `${lines.join("\n")}\n`;
  });
}

/** `b4work edit <id>` */
export function runEditCommand(args: EditCommandArgs): Promise<number> {
  return runWithCliApi(args, async (api) => {
    if (args.project !== undefined && args.clearProject) {
      throw new Error("Use either --project or --clear-project, not both.");
    }
    if ((args.today || args.scheduledFor !== undefined) && args.clearScheduled) {
      throw new Error("Use either --scheduled/--today or --clear-scheduled, not both.");
    }
    if (args.dueOn !== undefined && args.clearDue) {
      throw new Error("Use either --due or --clear-due, not both.");
    }

    const [{ spaces }, existing] = await Promise.all([
      api.get<{ spaces: SpaceWithMeta[] }>("/api/spaces"),
      resolveItemByIdOrPrefix(api, args.idOrPrefix),
    ]);
    const spaceById = new Map(spaces.map((entry) => [entry.space.id, entry]));

    const patch: Record<string, unknown> = {};
    if (args.title !== undefined) patch.title = args.title;

    let nextSpaceId: string | null = existing.spaceId;
    if (args.space !== undefined) {
      if (args.space.trim().toLowerCase() === "none") {
        nextSpaceId = null;
        patch.spaceId = null;
      } else {
        nextSpaceId = findSpaceId(spaces, args.space);
        patch.spaceId = nextSpaceId;
      }
    }

    if (args.clearProject || args.project?.trim().toLowerCase() === "none") {
      patch.projectId = null;
    } else if (args.project !== undefined) {
      if (args.space?.trim().toLowerCase() === "none") {
        throw new Error(
          "Items without a Space cannot belong to a project. Leave out --space none.",
        );
      }
      const foundProject = findProjectInSpaces(spaces, args.project, nextSpaceId ?? undefined);
      patch.projectId = foundProject.id;
      if (args.space === undefined && existing.spaceId !== foundProject.spaceId) {
        patch.spaceId = foundProject.spaceId;
        nextSpaceId = foundProject.spaceId;
      }
    }

    if (args.status !== undefined) {
      const targetSpace = nextSpaceId ? spaceById.get(nextSpaceId) : undefined;
      if (!targetSpace) {
        throw new Error("Items without a Space do not have statuses.");
      }
      const wanted = args.status.trim();
      const kind = STATUS_KINDS.find((k) => isNamed(k.group, wanted) || isNamed(k.name, wanted));
      const status =
        targetSpace.statuses.find((s) => isNamed(s.name, wanted)) ??
        (kind ? targetSpace.statuses.find((s) => s.group === kind.group) : undefined);
      if (!status) {
        throw notFound(
          "status",
          wanted,
          targetSpace.statuses.map((s) => s.name),
          ` in ${targetSpace.space.name}`,
        );
      }
      patch.statusId = status.id;
    }

    if (args.priority !== undefined) {
      patch.priority = parsePriority(args.priority);
    }

    if (args.clearScheduled) {
      patch.scheduledFor = null;
    } else if (args.today) {
      patch.scheduledFor = getLocalDateKey(new Date());
    } else if (args.scheduledFor !== undefined) {
      patch.scheduledFor = parseCalendarDate(args.scheduledFor, "--scheduled");
    }

    if (args.clearDue) {
      patch.dueAt = null;
    } else if (args.dueOn !== undefined) {
      patch.dueAt = `${parseCalendarDate(args.dueOn, "--due")}T23:59:59.000Z`;
    }

    if (args.clearParent) {
      patch.parentId = null;
    }

    if (Object.keys(patch).length === 0 && !args.promoteSubtasks) {
      throw new Error(
        "Say what to change, such as --title, --space, --project, --status, --priority, --scheduled, --due, --clear-parent, or --promote-subtasks.",
      );
    }

    let currentItem = existing;
    let droppedProjectName: string | undefined;
    let droppedCycleName: string | undefined;
    if (Object.keys(patch).length > 0) {
      const res = await api.patch<{
        item: Item;
        droppedProjectName?: string;
        droppedCycleName?: string;
      }>(`/api/items/${existing.id}`, patch);
      currentItem = res.item;
      droppedProjectName = res.droppedProjectName;
      droppedCycleName = res.droppedCycleName;
    }

    let promotedSubtasks = 0;
    if (args.promoteSubtasks) {
      const subtaskIds: string[] = [];
      let offset = 0;
      const pageSize = 200;
      while (true) {
        const page = await api.get<{ items: Item[]; total: number }>("/api/items", {
          parentId: existing.id,
          includeCompleted: "true",
          limit: String(pageSize),
          offset: String(offset),
        });
        for (const sub of page.items) subtaskIds.push(sub.id);
        offset += page.items.length;
        if (page.items.length === 0 || offset >= page.total) break;
      }

      const promotePatch: Record<string, unknown> = { parentId: null };
      if (currentItem.projectId) {
        promotePatch.projectId = currentItem.projectId;
      }
      for (let i = 0; i < subtaskIds.length; i += 200) {
        const chunk = subtaskIds.slice(i, i + 200);
        await api.post("/api/commands/items.bulk_update", {
          ids: chunk,
          patch: promotePatch,
        });
        promotedSubtasks += chunk.length;
      }
    }

    if (args.json) {
      return toJson({
        source: api.source,
        item: currentItem,
        ...(droppedProjectName ? { droppedProjectName } : {}),
        ...(droppedCycleName ? { droppedCycleName } : {}),
        ...(args.promoteSubtasks ? { promotedSubtasks } : {}),
      });
    }

    const spaceName = currentItem.spaceId
      ? spaceById.get(currentItem.spaceId)?.space.name
      : undefined;
    const projectName = currentItem.projectId
      ? spaces.flatMap((s) => s.projects ?? []).find((p) => p.id === currentItem.projectId)?.name
      : undefined;
    const tags = [
      spaceName,
      projectName,
      currentItem.priority !== "none" ? currentItem.priority : null,
      currentItem.scheduledFor ? currentItem.scheduledFor : null,
      currentItem.dueAt ? `due:${currentItem.dueAt.slice(0, 10)}` : null,
    ].filter((t): t is string => Boolean(t));
    const suffix = tags.length > 0 ? ` [${tags.join(" · ")}]` : "";
    const note = droppedProjectName
      ? `\nNote: left project "${droppedProjectName}" when moving Spaces.`
      : "";
    const promotedNote = args.promoteSubtasks
      ? `\nPromoted ${countOf(promotedSubtasks, "subtask")} to top-level items.`
      : "";
    return `Updated [${currentItem.id.slice(0, 6)}] "${currentItem.title}"${suffix}${note}${promotedNote}\n`;
  });
}

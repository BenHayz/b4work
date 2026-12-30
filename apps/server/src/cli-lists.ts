import {
  DateKeySchema,
  getLocalDateKey,
  type Item,
  type ItemPriority,
  ItemPrioritySchema,
  type SpaceList,
  type SpaceListWithCounts,
  type SpaceWithMeta,
  type SubtaskCount,
} from "@b4work/contracts";
import { STATUS_KINDS } from "@b4work/contracts/statuses";
import { countOf } from "@b4work/contracts/words";
import {
  type CliApi,
  type CliConnectionArgs,
  findListInSpaces,
  findSpaceId,
  runWithCliApi,
  toJson,
} from "./cliApi.ts";
import { describeItemInList } from "./cliItems.ts";
import { isNamed, notFound } from "./mcp/names.ts";

export interface ListsCommandArgs extends CliConnectionArgs {
  action?: "list" | "add" | "edit" | "archive" | "unarchive" | "delete";
  target?: string;
  space?: string;
  name?: string;
  description?: string;
  color?: string;
  includeAll?: boolean;
  unarchive?: boolean;
  json?: boolean;
}

export interface ListCommandArgs extends CliConnectionArgs {
  space?: string;
  list?: string;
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
  list?: string;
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

/** `b4work lists [--space <name>] [--all]` and `b4work lists add|edit|archive|unarchive|delete` */
export function runListsCommand(args: ListsCommandArgs): Promise<number> {
  return runWithCliApi(args, async (api) => {
    const { spaces } = await api.get<{ spaces: SpaceWithMeta[] }>("/api/spaces");
    const action = args.action ?? "list";

    if (action === "list") {
      if (args.space) {
        const spaceId = findSpaceId(spaces, args.space);
        const spaceName =
          spaces.find(({ space }) => space.id === spaceId)?.space.name ?? args.space;
        const { lists } = await api.get<{ lists: SpaceListWithCounts[] }>(
          `/api/spaces/${spaceId}/lists`,
          { includeArchived: args.includeAll ? "true" : undefined },
        );
        if (args.json) {
          return toJson({ source: api.source, spaceId, lists });
        }
        if (lists.length === 0) {
          return `Lists in ${spaceName} (0)\n  (none)\n`;
        }
        const lines = [`Lists in ${spaceName} (${lists.length})`];
        for (const entry of lists) {
          const parts: string[] = [countOf(entry.openItems, "open item")];
          if (entry.doneItems > 0) parts.push(`${entry.doneItems} done`);
          if (entry.list.archivedAt) parts.push("archived");
          lines.push(`  - [${entry.list.id.slice(0, 6)}] ${entry.list.name}: ${parts.join(" · ")}`);
        }
        return `${lines.join("\n")}\n`;
      }

      const targets = args.includeAll
        ? spaces
        : spaces.filter((entry) => entry.space.archivedAt === null);
      const fetched = await Promise.all(
        targets.map(async (entry) => {
          const { lists } = await api.get<{ lists: SpaceListWithCounts[] }>(
            `/api/spaces/${entry.space.id}/lists`,
            { includeArchived: args.includeAll ? "true" : undefined },
          );
          return lists.map((item) => ({ spaceName: entry.space.name, ...item }));
        }),
      );
      const allLists = fetched.flat();
      if (args.json) {
        return toJson({ source: api.source, lists: allLists });
      }
      if (allLists.length === 0) {
        return "Lists (0)\n  (none)\n";
      }
      const lines = [`Lists (${allLists.length})`];
      for (const entry of allLists) {
        const parts: string[] = [countOf(entry.openItems, "open item")];
        if (entry.doneItems > 0) parts.push(`${entry.doneItems} done`);
        if (entry.list.archivedAt) parts.push("archived");
        lines.push(
          `  - [${entry.list.id.slice(0, 6)}] ${entry.list.name} (${entry.spaceName}): ${parts.join(" · ")}`,
        );
      }
      return `${lines.join("\n")}\n`;
    }

    const target = args.target ?? "";
    if (action === "add") {
      if (!args.space) {
        throw new Error('Say which Space owns this list, such as: --space "Workshop"');
      }
      const spaceId = findSpaceId(spaces, args.space);
      const spaceName = spaces.find(({ space }) => space.id === spaceId)?.space.name ?? args.space;
      const body: Record<string, unknown> = { name: target };
      if (args.description !== undefined) body.description = args.description;
      if (args.color !== undefined) body.color = args.color;
      const { list } = await api.post<{ list: SpaceList }>(`/api/spaces/${spaceId}/lists`, body);
      if (args.json) return toJson({ source: api.source, list });
      return `Added list [${list.id.slice(0, 6)}] "${list.name}" [${spaceName}]\n`;
    }

    const spaceId = args.space ? findSpaceId(spaces, args.space) : undefined;
    const found = findListInSpaces(spaces, target, spaceId);
    const spaceName =
      spaces.find(({ space }) => space.id === found.spaceId)?.space.name ?? found.spaceId;

    if (action === "delete") {
      const result = await api.delete<{ deleted: boolean; affectedItems?: number }>(
        `/api/lists/${found.id}`,
      );
      if (args.json) return toJson({ source: api.source, list: found, ...result });
      const moved =
        result.affectedItems && result.affectedItems > 0
          ? ` (${countOf(result.affectedItems, "item")} moved to trash)`
          : "";
      return `Deleted list "${found.name}" from ${spaceName}${moved}\n`;
    }

    if (action === "archive" || action === "unarchive") {
      const shouldUnarchive = action === "unarchive" || Boolean(args.unarchive);
      const { list } = await api.patch<{ list: SpaceList }>(`/api/lists/${found.id}`, {
        archivedAt: shouldUnarchive ? null : new Date().toISOString(),
      });
      if (args.json) return toJson({ source: api.source, list });
      return `${shouldUnarchive ? "Unarchived" : "Archived"} list "${list.name}" (${spaceName})\n`;
    }

    // edit
    const patch: Record<string, unknown> = {};
    if (args.name !== undefined) patch.name = args.name;
    if (args.description !== undefined) patch.description = args.description;
    if (args.color !== undefined) patch.color = args.color;
    if (Object.keys(patch).length === 0) {
      throw new Error("Say what to change, such as --name, --description, or --color.");
    }
    const { list } = await api.patch<{ list: SpaceList }>(`/api/lists/${found.id}`, patch);
    if (args.json) return toJson({ source: api.source, list });
    return `Updated list [${list.id.slice(0, 6)}] "${list.name}" [${spaceName}]\n`;
  });
}

/** `b4work list` */
export function runListCommand(args: ListCommandArgs): Promise<number> {
  return runWithCliApi(args, async (api) => {
    const { spaces } = await api.get<{ spaces: SpaceWithMeta[] }>("/api/spaces");
    const spaceById = new Map(spaces.map((entry) => [entry.space.id, entry]));
    const listById = new Map(
      spaces.flatMap((entry) => (entry.lists ?? []).map((l) => [l.id, l] as const)),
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

    let listIdParam: string | undefined;
    let resolvedListName: string | undefined;
    if (args.list !== undefined) {
      const trimmed = args.list.trim();
      if (trimmed.toLowerCase() === "none") {
        listIdParam = "none";
        resolvedListName = "No list";
      } else {
        if (spaceIdParam === "null") {
          throw new Error("Items without a Space cannot belong to a list. Leave out --space none.");
        }
        const list = findListInSpaces(spaces, trimmed, resolvedSpace?.space.id);
        listIdParam = list.id;
        resolvedListName = list.name;
        if (!resolvedSpace) {
          resolvedSpace = spaceById.get(list.spaceId);
          spaceIdParam = list.spaceId;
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
      listId: listIdParam,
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
      resolvedListName,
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
      const listName = !listIdParam && item.listId ? listById.get(item.listId)?.name : undefined;
      lines.push(
        ...describeItemInList(item, {
          todayKey,
          spaceName,
          listName,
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

    if (args.list !== undefined) {
      if (args.space?.trim().toLowerCase() === "none") {
        throw new Error("Items without a Space cannot belong to a list. Leave out --space none.");
      }
      const foundList = findListInSpaces(spaces, args.list, nextSpaceId ?? undefined);
      patch.listId = foundList.id;
      if (args.space === undefined && existing.spaceId !== foundList.spaceId) {
        patch.spaceId = foundList.spaceId;
        nextSpaceId = foundList.spaceId;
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
        "Say what to change, such as --title, --space, --list, --status, --priority, --scheduled, --due, --clear-parent, or --promote-subtasks.",
      );
    }

    let currentItem = existing;
    let droppedCycleName: string | undefined;
    if (Object.keys(patch).length > 0) {
      const res = await api.patch<{
        item: Item;
        droppedCycleName?: string;
      }>(`/api/items/${existing.id}`, patch);
      currentItem = res.item;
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
      if (currentItem.listId) {
        promotePatch.listId = currentItem.listId;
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
        ...(droppedCycleName ? { droppedCycleName } : {}),
        ...(args.promoteSubtasks ? { promotedSubtasks } : {}),
      });
    }

    const spaceName = currentItem.spaceId
      ? spaceById.get(currentItem.spaceId)?.space.name
      : undefined;
    const listName = currentItem.listId
      ? spaces.flatMap((s) => s.lists ?? []).find((l) => l.id === currentItem.listId)?.name
      : undefined;
    const tags = [
      spaceName,
      listName,
      currentItem.priority !== "none" ? currentItem.priority : null,
      currentItem.scheduledFor ? currentItem.scheduledFor : null,
      currentItem.dueAt ? `due:${currentItem.dueAt.slice(0, 10)}` : null,
    ].filter((t): t is string => Boolean(t));
    const suffix = tags.length > 0 ? ` [${tags.join(" · ")}]` : "";
    const promotedNote = args.promoteSubtasks
      ? `\nPromoted ${countOf(promotedSubtasks, "subtask")} to top-level items.`
      : "";
    return `Updated [${currentItem.id.slice(0, 6)}] "${currentItem.title}"${suffix}${promotedNote}\n`;
  });
}

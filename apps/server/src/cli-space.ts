import {
  formatHumanDateKey,
  getLocalDateKey,
  type Item,
  PROJECT_STATUS_LABELS,
  type ProjectSummary,
  type ProjectsOverviewResponse,
  type ProjectWithProgress,
  type Space,
  type SpaceOverview,
  type SpaceWithMeta,
} from "@b4work/contracts";
import { describeCycle } from "@b4work/contracts/cycles";
import { describeWork } from "@b4work/contracts/metrics";
import {
  describeItemsDueAfterTarget,
  describeProjectProgress,
  describeTargetDate,
  formatTargetDateLabel,
} from "@b4work/contracts/projects";
import { OPEN_ITEM_FACTS, openItemsWithSubtasksLabel } from "@b4work/contracts/spaceOverview";
import { countOf } from "@b4work/contracts/words";
import { describeHabitInList } from "./cli-habits.ts";
import { type CliConnectionArgs, findSpaceId, runWithCliApi, toJson } from "./cliApi.ts";
import { describeItemInList } from "./cliItems.ts";

const MAX_INSTRUCTIONS_LENGTH = 160;

export interface SpaceCommandArgs extends CliConnectionArgs {
  /** Its name, its slug or its ID. */
  space: string;
  /** Optional target date (`YYYY-MM-DD`) to set on a project Space. */
  targetDate?: string;
  /** Remove any target date from the Space. */
  clearTargetDate?: boolean;
  archive?: boolean;
  unarchive?: boolean;
  json?: boolean;
}

export type ProjectsSortBy = "target" | "activity" | "name";

export interface ProjectsCommandArgs extends CliConnectionArgs {
  space?: string;
  sort?: ProjectsSortBy;
  includeAll?: boolean;
  json?: boolean;
}

/** Shows how a Space is doing, and what is next in it (or updates its target date / archive state). */
export function runSpaceCommand(args: SpaceCommandArgs): Promise<number> {
  return runWithCliApi(args, async (api) => {
    if (args.archive && args.unarchive) {
      throw new Error("Choose either --archive or --unarchive, not both.");
    }
    const { spaces } = await api.get<{ spaces: SpaceWithMeta[] }>("/api/spaces");
    const spaceId = findSpaceId(spaces, args.space);
    if (args.targetDate !== undefined && args.clearTargetDate) {
      throw new Error("Use either --target-date or --clear-target-date, not both.");
    }
    if (args.archive || args.unarchive) {
      const archivedAt = args.archive ? new Date().toISOString() : null;
      const { space } = await api.patch<{ space: Space }>(`/api/spaces/${spaceId}`, {
        archivedAt,
      });
      if (args.targetDate === undefined && !args.clearTargetDate) {
        if (args.json) return toJson({ source: api.source, space });
        return `${args.archive ? "Archived" : "Unarchived"} the Space "${space.name}"\n`;
      }
    }
    if (args.targetDate !== undefined || args.clearTargetDate) {
      const nextTarget = args.clearTargetDate ? null : (args.targetDate ?? null);
      await api.patch(`/api/spaces/${spaceId}`, { targetDate: nextTarget });
    }
    const { overview } = await api.get<{ overview: SpaceOverview }>(
      `/api/spaces/${spaceId}/overview`,
    );
    return args.json ? toJson({ source: api.source, overview }) : describeOverview(overview);
  });
}

/** Lists all projects (or all Spaces with `--all`, or one Space's projects with `--space`). */
export function runProjectsCommand(args: ProjectsCommandArgs): Promise<number> {
  return runWithCliApi(args, async (api) => {
    if (args.space) {
      const { spaces } = await api.get<{ spaces: SpaceWithMeta[] }>("/api/spaces");
      const spaceId = findSpaceId(spaces, args.space);
      const spaceName = spaces.find(({ space }) => space.id === spaceId)?.space.name ?? args.space;
      const { projects: rawProjects } = await api.get<{ projects: ProjectWithProgress[] }>(
        `/api/spaces/${spaceId}/projects`,
        { includeArchived: args.includeAll ? "true" : undefined },
      );
      const projects = args.sort ? sortSpaceProjects(rawProjects, args.sort) : rawProjects;
      const todayKey = getLocalDateKey(new Date());
      if (args.json) {
        return toJson({ source: api.source, spaceId, projects });
      }
      if (projects.length === 0) {
        return `Lists and projects in ${spaceName} (0)\n  (none)\n`;
      }
      const lines = [`Lists and projects in ${spaceName} (${projects.length})`];
      for (const entry of projects) {
        const parts: string[] = [];
        if (entry.project.kind === "list") {
          parts.push("List");
        } else {
          parts.push(PROJECT_STATUS_LABELS[entry.project.status]);
          const progress = describeProjectProgress(entry.doneItems, entry.totalItems);
          if (progress) parts.push(progress);
        }
        parts.push(countOf(entry.openItems, "open item"));
        if (entry.project.kind === "project" && entry.project.targetDate) {
          const target = describeTargetDate(entry.project.targetDate, todayKey, { style: "short" });
          parts.push(target.label);
          if ((entry.dueAfterTargetCount ?? 0) > 0) {
            parts.push(describeItemsDueAfterTarget(entry.dueAfterTargetCount ?? 0));
          }
        }
        if (entry.project.archivedAt) parts.push("archived");
        lines.push(
          `  - [${entry.project.id.slice(0, 6)}] ${entry.project.name}: ${parts.join(" · ")}`,
        );
      }
      return `${lines.join("\n")}\n`;
    }
    const response = await api.get<ProjectsOverviewResponse>("/api/projects", {
      includeAll: args.includeAll ? "true" : undefined,
    });
    const sorted = sortProjects(response.projects, args.sort ?? "target");
    if (args.json) {
      return toJson({ source: api.source, dateKey: response.dateKey, projects: sorted });
    }
    return describeProjectsList(sorted, response.dateKey, Boolean(args.includeAll));
  });
}

function sortSpaceProjects(
  projects: readonly ProjectWithProgress[],
  sortBy: ProjectsSortBy,
): ProjectWithProgress[] {
  const list = [...projects];
  const indexById = new Map(projects.map((p, idx) => [p.project.id, idx]));
  if (sortBy === "name") {
    return list.sort((a, b) => a.project.name.localeCompare(b.project.name));
  }
  if (sortBy === "activity") {
    return list.sort((a, b) => {
      const aTs = a.project.updatedAt ?? "";
      const bTs = b.project.updatedAt ?? "";
      if (aTs !== bTs) return aTs.localeCompare(bTs);
      return (indexById.get(a.project.id) ?? 0) - (indexById.get(b.project.id) ?? 0);
    });
  }
  return list.sort((a, b) => {
    const aTarget = a.project.targetDate;
    const bTarget = b.project.targetDate;
    if (aTarget && bTarget && aTarget !== bTarget) return aTarget.localeCompare(bTarget);
    if (aTarget && !bTarget) return -1;
    if (!aTarget && bTarget) return 1;
    return (indexById.get(a.project.id) ?? 0) - (indexById.get(b.project.id) ?? 0);
  });
}

function projectSummaryKey(p: ProjectSummary): string {
  return p.project ? `project:${p.project.id}` : `space:${p.space.id}`;
}

function projectDisplayName(p: ProjectSummary): string {
  return p.project ? p.project.name : p.space.name;
}

function sortProjects(
  projects: readonly ProjectSummary[],
  sortBy: ProjectsSortBy,
): ProjectSummary[] {
  const list = [...projects];
  if (sortBy === "target") {
    // The server already orders by target date first, then the user's Space order.
    return list;
  }
  if (sortBy === "name") {
    return list.sort((a, b) => projectDisplayName(a).localeCompare(projectDisplayName(b)));
  }
  const indexByKey = new Map(projects.map((p, idx) => [projectSummaryKey(p), idx]));
  return list.sort((a, b) => {
    const aTs = a.lastActivityAt ?? "";
    const bTs = b.lastActivityAt ?? "";
    if (aTs !== bTs) return aTs.localeCompare(bTs);
    return (
      (indexByKey.get(projectSummaryKey(a)) ?? 0) - (indexByKey.get(projectSummaryKey(b)) ?? 0)
    );
  });
}

function formatActivityDate(iso: string | null, todayKey: string): string {
  if (!iso) return "no activity yet";
  const parsed = new Date(iso);
  const dateKey = Number.isNaN(parsed.getTime()) ? iso.slice(0, 10) : getLocalDateKey(parsed);
  if (dateKey === todayKey) return "last change today";
  return `last change ${formatTargetDateLabel(dateKey, todayKey, "short")}`;
}

function describeProjectsList(
  projects: readonly ProjectSummary[],
  todayKey: string,
  includeAll: boolean,
): string {
  const heading = includeAll ? "Spaces" : "Projects";
  if (projects.length === 0) {
    return `${heading} (0)\n  (none)\n`;
  }
  const lines = [`${heading} (${projects.length})`];
  for (const project of projects) {
    const parts: string[] = [];
    if (project.project) {
      parts.push(PROJECT_STATUS_LABELS[project.project.status]);
    }
    const progress = describeProjectProgress(project.doneItems, project.totalItems);
    if (progress) parts.push(progress);
    parts.push(countOf(project.openItems, "open item"));
    if (project.doneLast7Days > 0) parts.push(`${project.doneLast7Days} done in last 7 days`);
    if (project.nextDue) {
      const dueDay = formatTargetDateLabel(project.nextDue.dueAt.slice(0, 10), todayKey, "short");
      parts.push(`next due: ${project.nextDue.title} (${dueDay})`);
    }
    if (project.targetDate) {
      const target = describeTargetDate(project.targetDate, todayKey, { style: "short" });
      parts.push(target.label);
      if (project.dueAfterTargetCount > 0) {
        parts.push(describeItemsDueAfterTarget(project.dueAfterTargetCount));
      }
    }
    parts.push(formatActivityDate(project.lastActivityAt, todayKey));
    const label = project.project
      ? `[${project.project.id.slice(0, 6)}] ${project.project.name} (${project.space.name})`
      : project.space.name;
    lines.push(`  - ${label}: ${parts.join(" · ")}`);
  }
  return `${lines.join("\n")}\n`;
}

function describeOverview(overview: SpaceOverview): string {
  const { space, open, statuses, approvalsWaiting, dateKey: todayKey } = overview;
  const describeItems = (items: readonly Item[]) =>
    items.flatMap((item) => describeItemInList(item, { ...overview, todayKey }));
  const section = (heading: string, lines: readonly string[]) =>
    lines.length > 0 ? ["", heading, ...lines] : [];

  const description = space.description.trim();
  const targetLine = overview.targetDate
    ? [
        describeTargetDate(overview.targetDate, todayKey, { style: "short" }).label,
        describeProjectProgress(overview.progress.done, overview.progress.total),
        describeItemsDueAfterTarget(overview.dueAfterTargetCount),
      ]
        .filter((part): part is string => Boolean(part))
        .join(" · ")
    : null;
  const facts = OPEN_ITEM_FACTS.filter(({ key }) => open[key] > 0).map(
    ({ key, label }) => `${open[key]} ${label.toLowerCase()}`,
  );
  const inStatuses = statuses
    .filter(({ items }) => items > 0)
    .map(({ name, items }) => `${name} ${items}`);
  const instructions = overview.agentInstructions?.replace(/\s+/g, " ").trim() ?? "";
  const title = space.archivedAt ? `${space.name} (archived)` : space.name;
  return [
    `${title}, ${formatHumanDateKey(todayKey)}`,
    ...(description ? [description] : []),
    ...(targetLine ? [targetLine] : []),
    "",
    ...(inStatuses.length > 0
      ? [
          facts.length > 0
            ? `${openItemsWithSubtasksLabel(open.total)}: ${facts.join(", ")}`
            : countOf(open.total, "open item"),
          inStatuses.join(" · "),
        ]
      : ["No items yet"]),
    ...section("Needs me", [
      ...describeItems(overview.needsMe),
      ...(approvalsWaiting > 0
        ? [`  - ${countOf(approvalsWaiting, "approval")} to look at with: b4work approvals`]
        : []),
    ]),
    ...section("Up next", describeItems(overview.upNext)),
    ...section(
      "In the last 7 days",
      describeWork(overview.last7Days.total).map((words) => `  ${words}`),
    ),
    ...section(
      "Projects",
      (overview.projects ?? [])
        .filter((entry) => entry.project.kind === "project")
        .map((entry) => {
          const parts = [
            PROJECT_STATUS_LABELS[entry.project.status],
            describeProjectProgress(entry.doneItems, entry.totalItems),
            entry.project.targetDate
              ? describeTargetDate(entry.project.targetDate, todayKey, { style: "short" }).label
              : null,
          ].filter((part): part is string => Boolean(part));
          return `  - [${entry.project.id.slice(0, 6)}] ${entry.project.name}: ${parts.join(" · ")}`;
        }),
    ),
    ...(() => {
      const lists = (overview.projects ?? []).filter((entry) => entry.project.kind === "list");
      return lists.length > 1
        ? section(
            "Lists",
            lists.map(
              (entry) =>
                `  - [${entry.project.id.slice(0, 6)}] ${entry.project.name}: ${countOf(entry.openItems, "open item")}`,
            ),
          )
        : [];
    })(),
    ...section(
      "Cycles",
      overview.cycles.map(({ cycle, ...counts }) => {
        const words = describeCycle({ ...cycle, ...counts }, todayKey);
        return `  - ${cycle.name}: ${words.join(", ")}`;
      }),
    ),
    ...section(
      "Habits",
      overview.habits.flatMap((entry) => describeHabitInList(entry)),
    ),
    ...section(
      "Pages",
      overview.pages.map(({ id, title }) => `  - [${id.slice(0, 6)}] ${title}`),
    ),
    ...section(
      "Instructions for agents",
      instructions.length > MAX_INSTRUCTIONS_LENGTH
        ? [`  ${instructions.slice(0, MAX_INSTRUCTIONS_LENGTH).trimEnd()}…`]
        : instructions
          ? [`  ${instructions}`]
          : [],
    ),
    "",
  ].join("\n");
}

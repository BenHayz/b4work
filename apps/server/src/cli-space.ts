import {
  formatHumanDateKey,
  type Item,
  type Space,
  type SpaceOverview,
  type SpaceWithMeta,
} from "@b4work/contracts";
import { describeCycle } from "@b4work/contracts/cycles";
import { describeWork } from "@b4work/contracts/metrics";
import { OPEN_ITEM_FACTS, openItemsWithSubtasksLabel } from "@b4work/contracts/spaceOverview";
import { countOf } from "@b4work/contracts/words";
import { describeHabitInList } from "./cli-habits.ts";
import { type CliConnectionArgs, findSpaceId, runWithCliApi, toJson } from "./cliApi.ts";
import { describeItemInList } from "./cliItems.ts";

const MAX_INSTRUCTIONS_LENGTH = 160;

export interface SpaceCommandArgs extends CliConnectionArgs {
  /** Its name, its slug or its ID. */
  space: string;
  archive?: boolean;
  unarchive?: boolean;
  json?: boolean;
}

/** Shows how a Space is doing, and what is next in it (or updates its archive state). */
export function runSpaceCommand(args: SpaceCommandArgs): Promise<number> {
  return runWithCliApi(args, async (api) => {
    if (args.archive && args.unarchive) {
      throw new Error("Choose either --archive or --unarchive, not both.");
    }
    const { spaces } = await api.get<{ spaces: SpaceWithMeta[] }>("/api/spaces");
    const spaceId = findSpaceId(spaces, args.space);
    if (args.archive || args.unarchive) {
      const archivedAt = args.archive ? new Date().toISOString() : null;
      const { space } = await api.patch<{ space: Space }>(`/api/spaces/${spaceId}`, {
        archivedAt,
      });
      if (args.json) return toJson({ source: api.source, space });
      return `${args.archive ? "Archived" : "Unarchived"} the Space "${space.name}"\n`;
    }
    const { overview } = await api.get<{ overview: SpaceOverview }>(
      `/api/spaces/${spaceId}/overview`,
    );
    return args.json ? toJson({ source: api.source, overview }) : describeOverview(overview);
  });
}

function describeOverview(overview: SpaceOverview): string {
  const { space, open, statuses, approvalsWaiting, dateKey: todayKey } = overview;
  const describeItems = (items: readonly Item[]) =>
    items.flatMap((item) => describeItemInList(item, { ...overview, todayKey }));
  const section = (heading: string, lines: readonly string[]) =>
    lines.length > 0 ? ["", heading, ...lines] : [];

  const description = space.description.trim();
  const facts = OPEN_ITEM_FACTS.filter(({ key }) => open[key] > 0).map(
    ({ key, label }) => `${open[key]} ${label.toLowerCase()}`,
  );
  const inStatuses = statuses
    .filter(({ items }) => items > 0)
    .map(({ name, items }) => `${name} ${items}`);
  const instructions = overview.agentInstructions?.replace(/\s+/g, " ").trim() ?? "";
  const title = space.archivedAt ? `${space.name} (archived)` : space.name;
  const lists = overview.lists ?? [];
  return [
    `${title}, ${formatHumanDateKey(todayKey)}`,
    ...(description ? [description] : []),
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
    ...(lists.length > 1
      ? section(
          "Lists",
          lists.map(
            (entry) =>
              `  - [${entry.list.id.slice(0, 6)}] ${entry.list.name}: ${countOf(entry.openItems, "open item")}`,
          ),
        )
      : []),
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

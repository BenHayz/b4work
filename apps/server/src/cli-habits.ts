import {
  DateKeySchema,
  formatHumanDateKey,
  getLocalDateKey,
  type HabitEntry,
  type HabitWithProgress,
  type SpaceWithMeta,
} from "@b4work/contracts";
import {
  describeHabitWeek,
  formatHabitAmount,
  formatHabitDailyProgress,
} from "@b4work/contracts/habits";
import { type CliConnectionArgs, findSpaceId, runWithCliApi, toJson } from "./cliApi.ts";
import { isNamed, notFound } from "./mcp/names.ts";

const MAX_NOTE_LENGTH = 300;

export interface HabitsCommandArgs extends CliConnectionArgs {
  subcommand?: "list" | "log";
  /** Its name, a part of it, or the first letters of its ID. */
  habit?: string;
  uncheck?: boolean;
  /** Daily amount to log for a numeric habit (e.g. 25 for 25 push-ups). */
  amount?: number;
  dateKey?: string;
  note?: string;
  spaceFlag?: string;
  archived?: boolean;
  json?: boolean;
}

/** Shows how habits are going, and checks them off. */
export function runHabitsCommand(args: HabitsCommandArgs): Promise<number> {
  return runWithCliApi(args, async (api) => {
    const dateKey = args.dateKey ?? getLocalDateKey(new Date());
    if (!DateKeySchema.safeParse(dateKey).success) {
      throw new Error(`"${dateKey}" is not a date. Write it as in 2026-12-24.`);
    }
    if (args.note && args.note.trim().length > MAX_NOTE_LENGTH) {
      throw new Error(`A note can have ${MAX_NOTE_LENGTH} characters at most.`);
    }
    if (
      args.amount !== undefined &&
      (!Number.isFinite(args.amount) || args.amount < 0 || args.amount > 1_000_000)
    ) {
      throw new Error("Amount must be a number between 0 and 1,000,000.");
    }

    const { spaces } = await api.get<{ spaces: SpaceWithMeta[] }>("/api/spaces");
    const isLog = args.subcommand === "log";
    const { habits } = await api.get<{ habits: HabitWithProgress[] }>("/api/habits", {
      date: dateKey,
      spaceId: args.spaceFlag ? findSpaceId(spaces, args.spaceFlag) : undefined,
      includeArchived: args.archived && !isLog ? "true" : undefined,
    });
    if (!isLog) {
      return args.json
        ? toJson({ source: api.source, dateKey, habits })
        : describeList(habits, spaces, dateKey);
    }

    const { habit } = findHabit(habits, args.habit ?? "", spaces);
    const payload: { dateKey: string; completed?: boolean; value?: number; note?: string } = {
      dateKey,
      note: args.note?.trim(),
    };
    if (args.amount !== undefined) {
      payload.value = args.amount;
      if (args.uncheck) payload.completed = false;
    } else {
      payload.completed = !args.uncheck;
    }
    const { entry } = await api.post<{ entry: HabitEntry }>(`/api/habits/${habit.id}/log`, payload);
    if (args.json) return toJson({ source: api.source, habit, entry });
    const note = entry.note ? `: ${entry.note}` : "";
    if (args.amount !== undefined && habit.dailyTarget != null) {
      const label =
        entry.value !== null
          ? `Logged ${formatHabitAmount(entry.value, habit.unit)} for "${habit.title}"`
          : `Cleared "${habit.title}"`;
      const status =
        entry.value !== null
          ? entry.completed
            ? " (done)"
            : ` (${formatHabitDailyProgress(entry.value, habit.dailyTarget, habit.unit)})`
          : "";
      return `${label} on ${formatHumanDateKey(dateKey)}${status}${note}\n`;
    }
    const change = `${entry.completed ? "Checked off" : "Unchecked"} "${habit.title}"`;
    return `${change} for ${formatHumanDateKey(dateKey)}${note}\n`;
  });
}

function describeList(
  habits: readonly HabitWithProgress[],
  spaces: readonly SpaceWithMeta[],
  dateKey: string,
): string {
  const lines = habits.flatMap((entry) => {
    const space = spaces.find((other) => other.space.id === entry.habit.spaceId)?.space;
    return describeHabitInList(entry, space?.name);
  });
  return [
    `Habits, ${formatHumanDateKey(dateKey)}`,
    ...(lines.length > 0 ? lines : ["  (none)"]),
    "",
  ].join("\n");
}

/** A habit in the list of a command, and on a second line what was noted about it. */
export function describeHabitInList(entry: HabitWithProgress, spaceName?: string): string[] {
  const { habit, completedToday, recentDays } = entry;
  const todayCell = recentDays.at(-1);
  const note = todayCell?.note;
  const title = [
    `[${habit.id.slice(0, 6)}] ${habit.title}`,
    ...(spaceName ? [`(${spaceName})`] : []),
    ...(habit.archivedAt ? ["[archived]"] : []),
  ].join(" ");
  const dailyPart =
    habit.dailyTarget != null
      ? [`${formatHabitDailyProgress(entry.valueToday ?? 0, habit.dailyTarget, habit.unit)} today`]
      : [];
  const summary = [...dailyPart, ...describeHabitWeek(entry)].join(", ");
  return [
    `  - [${completedToday ? "x" : " "}] ${title}: ${summary}`,
    ...(note ? [`      ↳ ${note}`] : []),
  ];
}

function findHabit(
  habits: readonly HabitWithProgress[],
  given: string,
  spaces: readonly SpaceWithMeta[],
): HabitWithProgress {
  const words = given.trim().toLowerCase();
  if (!words) {
    throw new Error("Give a habit name or ID.");
  }
  const ways: Array<(entry: HabitWithProgress) => boolean> = [
    ({ habit }) => words.length >= 6 && habit.id.toLowerCase().startsWith(words),
    ({ habit }) => isNamed(habit.title, words),
    ({ habit }) => habit.title.toLowerCase().includes(words),
  ];
  const found = ways.map((isMeant) => habits.filter(isMeant)).find((some) => some.length > 0) ?? [];
  const [habit, another] = found;
  if (habit && !another) return habit;
  if (habit) {
    const names = found
      .map(({ habit: entry }) => {
        const spaceName = entry.spaceId
          ? (spaces.find((other) => other.space.id === entry.spaceId)?.space.name ?? "a Space")
          : "No Space";
        return `"${entry.title}" (${spaceName}, ${entry.id.slice(0, 6)})`;
      })
      .join(", ");
    throw new Error(
      `Several habits fit "${given}": ${names}. Pass --space <name>, use the ID, or write more of the name.`,
    );
  }
  throw notFound(
    "habit",
    given,
    habits.map((entry) => entry.habit.title),
  );
}

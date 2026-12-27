import {
  type BootstrapActiveCycle,
  type CycleStatus,
  type SpaceWithMeta,
  formatHumanDateKey,
  getLocalDateKey,
} from "@b4work/contracts";
import { describeCycle } from "@b4work/contracts/cycles";
import { type CliConnectionArgs, findSpaceId, runWithCliApi, toJson } from "./cliApi.ts";

export interface CyclesCommandArgs extends CliConnectionArgs {
  spaceFlag?: string;
  /** The finished ones too. */
  all?: boolean;
  json?: boolean;
}

/** Shows the cycles, and how far each one is. */
export function runCyclesCommand(args: CyclesCommandArgs): Promise<number> {
  const includeCompleted = Boolean(args.all);
  return runWithCliApi(args, async (api) => {
    const { spaces } = await api.get<{ spaces: SpaceWithMeta[] }>("/api/spaces");
    const { cycles } = await api.get<{ cycles: BootstrapActiveCycle[] }>("/api/cycles", {
      spaceId: args.spaceFlag ? findSpaceId(spaces, args.spaceFlag) : undefined,
      includeCompleted: includeCompleted ? "true" : undefined,
    });
    return args.json
      ? toJson({ source: api.source, includeCompleted, cycles })
      : describeList(cycles);
  });
}

const HEADINGS: Record<CycleStatus, string> = {
  overdue: "Time is up",
  active: "Now",
  upcoming: "Coming up",
  completed: "Finished",
};

function describeList(cycles: readonly BootstrapActiveCycle[]): string {
  const today = getLocalDateKey(new Date());
  const groups = Object.entries(HEADINGS).flatMap(([status, heading]) => {
    const lines = cycles
      .filter((cycle) => cycle.status === status)
      .map(
        (cycle) =>
          `  - ${cycle.name} (${cycle.spaceName}): ${describeCycle(cycle, today).join(", ")}`,
      );
    return lines.length > 0 ? ["", heading, ...lines] : [];
  });
  return [
    `Cycles, ${formatHumanDateKey(today)}`,
    ...(groups.length > 0 ? groups : ["  (none)"]),
    "",
  ].join("\n");
}

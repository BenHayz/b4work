import { formatDuration } from "./date.ts";
import type { MetricsTotals } from "./index.ts";
import { countOf } from "./words.ts";

/** What got done: "5 items done, 2 of them by agents" and "1h 15m of focus time". */
export function describeWork(total: MetricsTotals): string[] {
  const { itemsDone, itemsDoneByAgents, focusMinutes } = total;
  const words: string[] = [];
  if (itemsDone > 0) {
    const byAgents =
      itemsDoneByAgents === 0
        ? ""
        : itemsDoneByAgents < itemsDone
          ? `, ${itemsDoneByAgents} of them by agents`
          : itemsDone === 1
            ? " by an agent"
            : ", all of them by agents";
    words.push(`${countOf(itemsDone, "item")} done${byAgents}`);
  }
  if (focusMinutes > 0) words.push(`${formatDuration(focusMinutes)} of focus time`);
  return words;
}

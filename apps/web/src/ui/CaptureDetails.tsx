import { formatDuration } from "@b4work/contracts/date";
import { formatRepeatRuleLabel } from "@b4work/contracts/recurrence";
import { dayInWords, useTodayDateKey } from "../lib/date.ts";
import type { ParsedQuickCapture } from "../lib/quickParse.ts";
import { waitingOnLabel } from "../lib/waitingOn.ts";

/** What was understood of a line like "Order tiles !high due:fri", apart from the title. */
export function CaptureDetails(props: { parsed: ParsedQuickCapture }) {
  const { parsed } = props;
  const todayKey = useTodayDateKey();
  const details = [
    parsed.spaceName && `Space: ${parsed.spaceName}`,
    parsed.priority && `Priority: ${parsed.priority}`,
    parsed.scheduledFor && `Scheduled: ${dayInWords(parsed.scheduledFor, todayKey)}`,
    parsed.daySlot && `In the ${parsed.daySlot}`,
    parsed.dueDateKey && `Due: ${dayInWords(parsed.dueDateKey, todayKey)}`,
    parsed.estimatedMinutes !== undefined && `~${formatDuration(parsed.estimatedMinutes)}`,
    parsed.repeatRule && `Repeat: ${formatRepeatRuleLabel(parsed.repeatRule)}`,
    parsed.waitingOn &&
      (parsed.waitingOn === "other" && parsed.waitingNote
        ? `Waiting on: ${parsed.waitingNote}`
        : `Waiting on: ${waitingOnLabel(parsed.waitingOn)}`),
    ...parsed.labelNames.map((name) => `#${name}`),
  ].filter((detail) => typeof detail === "string");
  return (
    <>
      {details.map((detail) => (
        <span
          key={detail}
          className="rounded bg-ink-secondary/10 px-1.5 py-0.5 text-[11px] text-ink-secondary"
        >
          {detail}
        </span>
      ))}
      {parsed.warnings.map((warning) => (
        <span
          key={`${warning.token}:${warning.reason}`}
          className="rounded bg-warning/15 px-1.5 py-0.5 text-[11px] text-warning"
        >
          {warning.reason}
        </span>
      ))}
    </>
  );
}

import { formatDuration } from "@b4work/contracts/date";
import { shortAddress } from "@b4work/contracts/itemLinks";
import { formatRepeatRuleLabel } from "@b4work/contracts/recurrence";
import { Link2 } from "lucide-react";
import type { ReactNode } from "react";
import { dayInWords, useTodayDateKey } from "../lib/date.ts";
import type { ParsedQuickCapture } from "../lib/quickParse.ts";
import { waitingOnLabel } from "../lib/waitingOn.ts";
import { Bidi } from "./BidiText.tsx";

/** What was understood of a line like "Order tiles !high due:fri", apart from the title. */
export function CaptureDetails(props: { parsed: ParsedQuickCapture }) {
  const { parsed } = props;
  const todayKey = useTodayDateKey();
  const details: Array<{ key: string; content: ReactNode }> = [];
  if (parsed.spaceName) {
    details.push({
      key: `space:${parsed.spaceName}`,
      content: (
        <>
          Space: <Bidi className="b4-bidi">{parsed.spaceName}</Bidi>
        </>
      ),
    });
  }
  if (parsed.priority) {
    details.push({ key: `priority:${parsed.priority}`, content: `Priority: ${parsed.priority}` });
  }
  if (parsed.scheduledFor) {
    details.push({
      key: `scheduled:${parsed.scheduledFor}`,
      content: `Scheduled: ${dayInWords(parsed.scheduledFor, todayKey)}`,
    });
  }
  if (parsed.startTime) {
    details.push({ key: `time:${parsed.startTime}`, content: `At ${parsed.startTime}` });
  }
  if (parsed.daySlot) {
    details.push({ key: `slot:${parsed.daySlot}`, content: `In the ${parsed.daySlot}` });
  }
  if (parsed.dueDateKey) {
    details.push({
      key: `due:${parsed.dueDateKey}`,
      content: `Due: ${dayInWords(parsed.dueDateKey, todayKey)}`,
    });
  }
  if (parsed.estimatedMinutes !== undefined) {
    details.push({
      key: `est:${parsed.estimatedMinutes}`,
      content: `~${formatDuration(parsed.estimatedMinutes)}`,
    });
  }
  if (parsed.repeatRule) {
    const label = formatRepeatRuleLabel(parsed.repeatRule, {
      refYear: Number(todayKey.slice(0, 4)),
    });
    details.push({ key: `repeat:${label}`, content: `Repeat: ${label}` });
  }
  if (parsed.waitingOn) {
    details.push({
      key: `waiting:${parsed.waitingOn}:${parsed.waitingNote ?? ""}`,
      content:
        parsed.waitingOn === "other" && parsed.waitingNote ? (
          <>
            Waiting on: <Bidi className="b4-bidi">{parsed.waitingNote}</Bidi>
          </>
        ) : (
          `Waiting on: ${waitingOnLabel(parsed.waitingOn)}`
        ),
    });
  }
  for (const name of parsed.labelNames) {
    details.push({
      key: `label:${name}`,
      content: (
        <>
          #<Bidi className="b4-bidi">{name}</Bidi>
        </>
      ),
    });
  }
  for (const link of parsed.links) {
    details.push({
      key: `link:${link.url}`,
      content: (
        <span className="inline-flex items-center gap-1" title={link.url}>
          <Link2 className="h-3 w-3 shrink-0" aria-hidden="true" />
          <Bidi className="b4-bidi">{shortAddress(link.url)}</Bidi>
        </span>
      ),
    });
  }
  return (
    <>
      {details.map(({ key, content }) => (
        <span
          key={key}
          className="rounded bg-ink-secondary/10 px-1.5 py-0.5 text-2xs text-ink-secondary"
        >
          {content}
        </span>
      ))}
      {parsed.warnings.map((warning) => (
        <span
          key={`${warning.token}:${warning.reason}`}
          className="rounded bg-warning/15 px-1.5 py-0.5 text-2xs text-warning"
        >
          {warning.reason}
        </span>
      ))}
    </>
  );
}

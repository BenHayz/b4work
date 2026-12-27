import type { FocusSession } from "@b4work/contracts";
import { formatDuration } from "@b4work/contracts/date";
import { countOf } from "@b4work/contracts/words";
import { focusLabel } from "../../lib/focusFormat.ts";
import { FocusSessions } from "../../ui/FocusSessions.tsx";
import { LIST_CARD } from "../../ui/listStyles.ts";

/** How long someone focused on a day. The sessions show once someone wants to know. */
export function FocusLog(props: {
  /** Those that count. */
  sessions: readonly FocusSession[];
  totalMinutes: number;
  onOpenItem: (itemId: string) => void;
}) {
  const { sessions } = props;
  if (sessions.length === 0) return null;
  return (
    <details className="text-xs text-ink-secondary">
      <summary className="w-fit cursor-pointer hover:text-ink-primary">
        {formatDuration(props.totalMinutes)} of focus in {countOf(sessions.length, "session")}
      </summary>
      <div className={`mt-2 ${LIST_CARD}`}>
        <FocusSessions sessions={sessions} nameOf={focusLabel} onOpenItem={props.onOpenItem} />
      </div>
    </details>
  );
}

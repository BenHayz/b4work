import { formatDuration } from "@b4work/contracts/date";
import { countOf } from "@b4work/contracts/words";
import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api.ts";
import { formatHumanDateKey } from "../lib/date.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { FocusSessions } from "../ui/FocusSessions.tsx";
import { LIST_CARD } from "../ui/listStyles.ts";

/** How long someone has focused on an item, and when. */
export function ItemFocusTime(props: { itemId: string; isRunning: boolean; isPaused?: boolean }) {
  const { itemId, isRunning, isPaused = false } = props;
  const { data } = useQuery({
    queryKey: queryKeys.itemFocus(itemId),
    queryFn: () => api.getItemFocus(itemId),
  });
  if (!data?.summary.completedCount) {
    return (
      isRunning && (
        <p className="text-xs text-ink-secondary">
          {isPaused
            ? "The focus timer is paused for this."
            : "The focus timer is running for this."}
        </p>
      )
    );
  }
  const { completedCount, totalMinutes, sessions } = data.summary;
  return (
    <details className="text-xs text-ink-secondary">
      <summary className="w-fit cursor-pointer hover:text-ink-primary">
        Focused for {formatDuration(totalMinutes)} in {countOf(completedCount, "session")}
        {isRunning && (isPaused ? ", and the timer is paused" : ", and the timer is running")}
      </summary>
      <div className={`${LIST_CARD} mt-2`}>
        <FocusSessions
          sessions={sessions}
          nameOf={(session) => formatHumanDateKey(session.dateKey)}
        />
      </div>
    </details>
  );
}

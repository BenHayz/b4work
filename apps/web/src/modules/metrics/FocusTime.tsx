import type { MetricsSummary, MetricsTotals, SpaceWithMeta } from "@b4work/contracts";
import { formatDuration } from "@b4work/contracts/date";
import { capitalize, countOf } from "@b4work/contracts/words";
import { useQuery } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { useState } from "react";
import { api } from "../../lib/api.ts";
import { dayInWords } from "../../lib/date.ts";
import { focusLabel } from "../../lib/focusFormat.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { SECONDARY_BUTTON } from "../../ui/buttonStyles.ts";
import { AddFocusDialog } from "../../ui/FocusDialogs.tsx";
import { FocusSessions } from "../../ui/FocusSessions.tsx";
import { LoadError } from "../../ui/LoadError.tsx";
import { LIST_CARD } from "../../ui/listStyles.ts";
import { Section } from "../../ui/Section.tsx";
import { BySpace, SideBySide, WeekdayAverages } from "./Breakdown.tsx";
import { DayChart } from "./DayChart.tsx";
import type { Series, Wording } from "./figures.ts";
import { ShortList } from "./ShortList.tsx";

const SERIES: Series<MetricsTotals>[] = [
  { name: "Focus time", color: "bg-accent", of: ({ focusMinutes }) => focusMinutes },
];
const WORDING: Wording = { short: formatDuration, long: formatDuration };

/** As many as the server gives at once. */
const MAX_SESSIONS = 200;

export function FocusTime(props: {
  summary: MetricsSummary;
  todayKey: string;
  spaces: readonly SpaceWithMeta[];
  onOpenItem: (itemId: string) => void;
}) {
  const { summary, todayKey } = props;
  const { days, total, estimates } = summary;
  const [isAdding, setIsAdding] = useState(false);
  const from = days[0]?.dateKey ?? todayKey;
  const { data, isError, refetch } = useQuery({
    queryKey: queryKeys.focusRange(from, todayKey),
    queryFn: () => api.listFocusSessions({ from, to: todayKey, limit: MAX_SESSIONS }),
  });
  const sessions = data?.sessions.filter(({ status }) => status === "completed") ?? [];
  const addButton = (
    <button type="button" onClick={() => setIsAdding(true)} className={SECONDARY_BUTTON}>
      <Plus className="h-3.5 w-3.5" />
      Add time by hand
    </button>
  );

  return (
    <>
      {total.focusSessions === 0 ? (
        <div className="space-y-3 text-sm text-ink-secondary">
          <p>
            No focus time in the last {countOf(days.length / 7, "week")}. Start the timer on Today,
            or add time that you didn't start it for.
          </p>
          {addButton}
        </div>
      ) : (
        <>
          <DayChart
            days={days}
            series={SERIES}
            wording={WORDING}
            todayKey={todayKey}
            isTime
            atLeast={60}
          />
          <SideBySide>
            <BySpace spaces={summary.spaces} series={SERIES} wording={WORDING} />
            <WeekdayAverages days={days} series={SERIES} wording={WORDING} />
          </SideBySide>
          {estimates && (
            <Section title="Estimates">
              <p className="text-sm text-ink-secondary">
                You planned {formatDuration(estimates.estimatedMinutes)} for{" "}
                {countOf(estimates.items, "finished item")} with an estimate, and focused on{" "}
                {estimates.items === 1 ? "it" : "them"} for {formatDuration(estimates.focusMinutes)}
                .
              </p>
            </Section>
          )}
          <Section title="Sessions" count={total.focusSessions} action={addButton}>
            {data ? (
              <ShortList entries={sessions} total={total.focusSessions}>
                {(shown) => (
                  <div className={LIST_CARD}>
                    <FocusSessions
                      sessions={shown}
                      nameOf={focusLabel}
                      detailOf={({ dateKey }) => capitalize(dayInWords(dateKey, todayKey))}
                      onOpenItem={props.onOpenItem}
                    />
                  </div>
                )}
              </ShortList>
            ) : isError ? (
              <LoadError
                message="Could not load your focus sessions."
                onRetry={() => void refetch()}
              />
            ) : (
              <p className="text-sm text-ink-secondary">Loading...</p>
            )}
          </Section>
        </>
      )}
      {isAdding && (
        <AddFocusDialog
          spaces={props.spaces}
          dateKey={todayKey}
          onClose={() => setIsAdding(false)}
        />
      )}
    </>
  );
}

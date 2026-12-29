import type { MetricsSummary, MetricsTotals, SpaceWithMeta } from "@b4work/contracts";
import { formatDuration } from "@b4work/contracts/date";
import { capitalize, countOf } from "@b4work/contracts/words";
import { useQuery } from "@tanstack/react-query";
import { Download, Plus } from "lucide-react";
import { useState } from "react";
import { api, explainError } from "../../lib/api.ts";
import { dayInWords } from "../../lib/date.ts";
import { focusLabel } from "../../lib/focusFormat.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { useToast } from "../../lib/toast.tsx";
import { Bidi } from "../../ui/BidiText.tsx";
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

/** As many sessions as the server returns in one list call. */
const MAX_SESSIONS = 500;

export function FocusTime(props: {
  summary: MetricsSummary;
  todayKey: string;
  spaces: readonly SpaceWithMeta[];
  emptyPeriodPhrase: string;
  spaceId?: string | null;
  onSelectSpace?: (spaceId: string | null) => void;
  onOpenItem: (itemId: string) => void;
}) {
  const { summary, todayKey, emptyPeriodPhrase, spaceId, onSelectSpace } = props;
  const { days, total, estimates, focusByItem } = summary;
  const toast = useToast();
  const [isAdding, setIsAdding] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const from = days[0]?.dateKey ?? todayKey;
  const to = days.at(-1)?.dateKey ?? todayKey;
  const isSpaceFiltered = spaceId !== undefined;
  const { data, isError, refetch } = useQuery({
    queryKey: queryKeys.focusRange(from, to, spaceId),
    queryFn: () => api.listFocusSessions({ from, to, spaceId, limit: MAX_SESSIONS }),
  });
  const sessions = data?.sessions.filter(({ status }) => status === "completed") ?? [];
  const itemFocusEntries = (focusByItem ?? []).filter(
    (entry): entry is typeof entry & { itemId: string } => entry.itemId !== null,
  );
  const spaceNameById = new Map(props.spaces.map(({ space }) => [space.id, space.name]));

  async function handleExportCsv() {
    if (isExporting) return;
    setIsExporting(true);
    try {
      const csv = await api.downloadFocusSessionsCsv({ from, to, spaceId });
      const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `b4work-focus-${from}-to-${to}.csv`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      toast.push({ tone: "error", message: explainError(err, "Could not export sessions.") });
    } finally {
      setIsExporting(false);
    }
  }

  const addButton = (
    <button type="button" onClick={() => setIsAdding(true)} className={SECONDARY_BUTTON}>
      <Plus className="h-3.5 w-3.5" />
      Add time by hand
    </button>
  );
  const exportButton = (
    <button
      type="button"
      disabled={isExporting}
      onClick={() => void handleExportCsv()}
      className={SECONDARY_BUTTON}
    >
      <Download className="h-3.5 w-3.5" />
      {isExporting ? "Exporting..." : "Export CSV"}
    </button>
  );

  return (
    <>
      {total.focusSessions === 0 ? (
        <div className="space-y-3 text-sm text-ink-secondary">
          <p>
            No focus time {emptyPeriodPhrase}. Start the timer on Today, or add time that you didn't
            start it for.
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
            <BySpace
              spaces={summary.spaces}
              series={SERIES}
              wording={WORDING}
              hide={isSpaceFiltered}
              onSelectSpace={onSelectSpace}
            />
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
          {itemFocusEntries.length > 0 && (
            <Section title="By item" count={itemFocusEntries.length}>
              <ShortList entries={itemFocusEntries} total={itemFocusEntries.length}>
                {(shown) => (
                  <ul className={LIST_CARD}>
                    {shown.map((entry) => {
                      const spaceName =
                        !isSpaceFiltered && entry.spaceId
                          ? spaceNameById.get(entry.spaceId)
                          : undefined;
                      return (
                        <li
                          key={entry.itemId}
                          className="flex flex-wrap items-baseline gap-x-3 px-4 py-2 text-xs"
                        >
                          <span className="w-14 shrink-0 text-ink-secondary tabular-nums">
                            {formatDuration(entry.minutes)}
                          </span>
                          <button
                            type="button"
                            onClick={() => props.onOpenItem(entry.itemId)}
                            className="b4-bidi min-w-0 flex-1 basis-40 rounded text-left text-sm break-words text-ink-primary focus-visible:outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-accent"
                          >
                            <Bidi>{entry.title}</Bidi>
                            {entry.parentTitle && (
                              <span className="text-ink-secondary">
                                {" "}
                                · <Bidi className="b4-bidi">{entry.parentTitle}</Bidi>
                              </span>
                            )}
                          </button>
                          <span className="text-ink-muted">
                            {spaceName && (
                              <>
                                <Bidi className="b4-bidi">{spaceName}</Bidi>
                                {" · "}
                              </>
                            )}
                            {countOf(entry.sessions, "session")}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </ShortList>
            </Section>
          )}
          <Section
            title="Sessions"
            count={total.focusSessions}
            action={
              <div className="flex flex-wrap items-center gap-2">
                {exportButton}
                {addButton}
              </div>
            }
          >
            {data ? (
              <ShortList entries={sessions} total={total.focusSessions}>
                {(shown) => (
                  <div className={LIST_CARD}>
                    <FocusSessions
                      sessions={shown}
                      nameOf={focusLabel}
                      detailOf={({ dateKey }) => capitalize(dayInWords(dateKey, todayKey))}
                      spaces={props.spaces}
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
          dateKey={to <= todayKey ? to : todayKey}
          onClose={() => setIsAdding(false)}
        />
      )}
    </>
  );
}

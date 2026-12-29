import { formatLongMonthDay } from "../../lib/date.ts";

/** Quiet one-line note for older finished items hidden behind the default two-week window. */
export function OlderDoneLine(props: {
  count: number;
  cutoffDateKey: string;
  todayKey: string;
  onShow?: () => void;
  className?: string;
}) {
  const { count, cutoffDateKey, todayKey, onShow, className } = props;
  if (count <= 0) return null;
  const cutoff = formatLongMonthDay(cutoffDateKey, todayKey);
  return (
    <div
      className={`flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-ink-secondary ${className ?? ""}`}
    >
      <span className="tabular-nums">
        {count} done before {cutoff}
      </span>
      {onShow && (
        <>
          <span aria-hidden="true" className="text-ink-muted">
            ·
          </span>
          <button
            type="button"
            onClick={onShow}
            className="rounded font-medium text-link hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
          >
            Show
          </button>
        </>
      )}
    </div>
  );
}

import type { ReactNode } from "react";

export interface Bar {
  key: string;
  name: ReactNode;
  /** What the bar is made of. */
  parts: ReadonlyArray<{ value: number; color: string }>;
  /** What a full bar would be. Without it, the longest bar of the list is full. */
  full?: number;
  text: string;
  /** Optional click action (such as filtering Metrics to one Space). */
  onClick?: () => void;
}

/** Names with a bar and a number each, which are easy to compare. */
export function BarList(props: { bars: readonly Bar[] }) {
  const lengthOf = ({ parts }: Bar) => parts.reduce((sum, { value }) => sum + value, 0);
  const longest = Math.max(0, ...props.bars.map(lengthOf));
  return (
    <ul className="grid grid-cols-[fit-content(45%)_1fr_auto] gap-x-3 gap-y-2 text-xs text-ink-secondary">
      {props.bars.map((bar) => (
        <li key={bar.key} className="col-span-full grid grid-cols-subgrid items-center">
          {bar.onClick ? (
            <button
              type="button"
              onClick={bar.onClick}
              className="min-w-0 rounded text-left break-words text-ink-primary focus-visible:outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-accent"
            >
              {bar.name}
            </button>
          ) : (
            <span className="min-w-0 break-words text-ink-primary">{bar.name}</span>
          )}
          <span
            aria-hidden="true"
            className={`flex h-2 gap-0.5 rounded-r ${bar.full ? "overflow-hidden bg-surface-hover" : ""}`}
          >
            {bar.parts
              .filter(({ value }) => value > 0)
              .map(({ value, color }) => (
                <span
                  key={color}
                  className={`min-w-0.5 last:rounded-r ${color}`}
                  style={{ width: `${(value / Math.max(1, bar.full ?? longest)) * 100}%` }}
                />
              ))}
          </span>
          <span className="text-right tabular-nums">{bar.text}</span>
        </li>
      ))}
    </ul>
  );
}

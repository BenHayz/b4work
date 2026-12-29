import type { MetricsDay } from "@b4work/contracts";
import { Section } from "../../ui/Section.tsx";
import {
  bucketOf,
  type Column,
  pickLines,
  type Series,
  toColumns,
  type Wording,
} from "./figures.ts";

/** A column for every day, week, or month depending on the span. */
export function DayChart(props: {
  days: readonly MetricsDay[];
  series: readonly Series[];
  wording: Wording;
  todayKey: string;
  /** The numbers are minutes. */
  isTime?: boolean;
  /** The chart goes at least up to here, so that a small number looks small. */
  atLeast: number;
}) {
  const { series, wording } = props;
  const bucket = bucketOf(props.days);
  const title = bucket === "month" ? "Each month" : bucket === "week" ? "Each week" : "Each day";
  const rowHeader = bucket === "month" ? "Month" : bucket === "week" ? "Week" : "Day";
  const columns = toColumns(props.days, series, props.todayKey);
  const totals = columns.map(totalOf);
  const lines = pickLines(Math.max(props.atLeast, ...totals), props.isTime ?? false);
  const top = lines.at(-1) ?? 1;
  const heightOf = (value: number) => `${(value / top) * 100}%`;

  return (
    <Section
      title={title}
      action={series.length > 1 && <Legend series={series} columns={columns} wording={wording} />}
    >
      <div className="rounded-lg border border-border-subtle bg-surface-elevated p-4 text-2xs text-ink-muted">
        <div aria-hidden="true" className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-1 pt-2">
          <div className="-my-2 flex flex-col-reverse justify-between text-right leading-4 tabular-nums">
            {lines.map((line) => (
              <span key={line}>{line === 0 ? "0" : wording.short(line)}</span>
            ))}
          </div>
          <div className="relative flex h-40">
            {lines.map((line) => (
              <div
                key={line}
                className={`absolute inset-x-0 border-t ${line === 0 ? "border-border-strong" : "border-border-subtle"}`}
                style={{ bottom: heightOf(line) }}
              />
            ))}
            {columns.map((column, index) => (
              <div
                key={column.dateKey}
                className="group relative flex min-w-0 flex-1 justify-center px-px hover:bg-surface-hover/60"
              >
                <div className="flex h-full w-full max-w-6 flex-col-reverse gap-0.5">
                  {series.map(({ name, color }, part) => {
                    const value = column.values[part] ?? 0;
                    return value > 0 ? (
                      <div
                        key={name}
                        className={`relative min-h-0.5 last:rounded-t ${color}`}
                        style={{ height: heightOf(value) }}
                      />
                    ) : null;
                  })}
                </div>
                <div
                  className={`pointer-events-none absolute top-0 z-10 hidden rounded-md border border-border-strong bg-surface-card px-2 py-1.5 whitespace-nowrap text-ink-secondary shadow-lg group-[:hover]:block ${
                    index < columns.length / 2 ? "left-full ml-1" : "right-full mr-1"
                  }`}
                >
                  <p>{column.name}</p>
                  <p className="text-xs font-medium text-ink-primary">
                    {wording.long(totalOf(column))}
                  </p>
                  {series.length > 1 &&
                    series.map(({ name, color }, part) => (
                      <p key={name} className="flex items-center gap-1.5">
                        <span className={`h-2 w-2 rounded-xs ${color}`} />
                        {name} {wording.short(column.values[part] ?? 0)}
                      </p>
                    ))}
                </div>
              </div>
            ))}
          </div>
          <div className="relative col-start-2 h-4 leading-4">
            {columns.map(({ dateKey, tick }, index) =>
              tick ? (
                <span
                  key={dateKey}
                  className="absolute -translate-x-1/2 whitespace-nowrap"
                  style={{ left: `${((index + 0.5) / columns.length) * 100}%` }}
                >
                  {tick}
                </span>
              ) : null,
            )}
          </div>
        </div>

        <details className="mt-3 text-xs text-ink-secondary">
          <summary className="w-fit cursor-pointer hover:text-ink-primary">As a table</summary>
          <table className="mt-2 w-full max-w-md text-left tabular-nums">
            <thead className="text-ink-muted">
              <tr>
                <th scope="col" className="py-1 font-normal">
                  {rowHeader}
                </th>
                {series.map(({ name }) => (
                  <th key={name} scope="col" className="py-1 text-right font-normal">
                    {name}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-border-subtle">
              {columns.map((column) => (
                <tr key={column.dateKey}>
                  <th scope="row" className="py-1 font-normal">
                    {column.name}
                  </th>
                  {series.map(({ name }, part) => (
                    <td key={name} className="py-1 text-right">
                      {wording.short(column.values[part] ?? 0)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      </div>
    </Section>
  );
}

function totalOf({ values }: Column): number {
  return values.reduce((sum, value) => sum + value, 0);
}

function Legend(props: {
  series: readonly Series[];
  columns: readonly Column[];
  wording: Wording;
}) {
  return (
    <ul className="flex gap-4 text-xs text-ink-secondary">
      {props.series.map(({ name, color }, part) => (
        <li key={name} className="flex items-center gap-1.5">
          <span className={`h-2.5 w-2.5 rounded-xs ${color}`} />
          {name}{" "}
          {props.wording.short(
            props.columns.reduce((sum, { values }) => sum + (values[part] ?? 0), 0),
          )}
        </li>
      ))}
    </ul>
  );
}

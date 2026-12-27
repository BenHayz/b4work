import { type ReactNode, useId } from "react";

/** A part of a page: its title, how much is in it, and what can be done with all of it. */
export function Section(props: {
  title: string;
  /** How many there are, or something longer such as "1 of 3 done". */
  count?: number | string;
  action?: ReactNode;
  children: ReactNode;
}) {
  const titleId = useId();
  return (
    <section aria-labelledby={titleId} className="space-y-2">
      <div className="flex min-h-7.5 flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-ink-primary">
          <span id={titleId}>{props.title}</span>
          {Boolean(props.count) && (
            <span className="ml-2 font-normal text-ink-muted">{props.count}</span>
          )}
        </h2>
        {props.action}
      </div>
      {props.children}
    </section>
  );
}

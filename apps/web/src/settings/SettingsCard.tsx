import { type ReactNode, useId } from "react";

/** One topic in the settings: what it is, its main control, and the rest below. */
export function SettingsCard(props: {
  id?: string;
  title: string;
  description?: ReactNode;
  /** A switch or button beside the title. */
  action?: ReactNode;
  children?: ReactNode;
}) {
  const titleId = useId();
  return (
    <section
      id={props.id}
      aria-labelledby={titleId}
      className="space-y-3 rounded-[10px] border border-border-subtle bg-surface-elevated p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2.5">
        <div className="min-w-0 flex-1 basis-64">
          <h2 id={titleId} className="text-sm font-semibold text-ink-primary">
            {props.title}
          </h2>
          {props.description && (
            <p className="mt-0.5 text-xs leading-relaxed text-ink-secondary">{props.description}</p>
          )}
        </div>
        {props.action}
      </div>
      {props.children}
    </section>
  );
}

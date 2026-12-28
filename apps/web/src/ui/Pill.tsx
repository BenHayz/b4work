import type { ReactNode } from "react";

/** One of several choices next to each other, such as filters or views. */
export function Pill(props: {
  pressed: boolean;
  disabled?: boolean;
  onClick: () => void;
  onDoubleClick?: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={props.pressed}
      disabled={props.disabled}
      onClick={props.onClick}
      onDoubleClick={props.onDoubleClick}
      className={`inline-flex max-w-full shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50 ${
        props.pressed
          ? "border-accent/60 bg-accent/12 text-ink-primary forced-colors:border-[Highlight] forced-colors:bg-[Highlight] forced-colors:text-[HighlightText]"
          : "border-border-subtle text-ink-secondary hover:border-border-strong hover:bg-surface-hover hover:text-ink-primary"
      }`}
    >
      {props.children}
    </button>
  );
}

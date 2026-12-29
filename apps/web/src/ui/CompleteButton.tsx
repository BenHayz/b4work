import { Check, X } from "lucide-react";
import type { CSSProperties } from "react";

/** The circle in front of an item: a click marks it as done, and another click takes that back. */
export function CompleteButton(props: {
  title: string;
  done: boolean;
  canceled?: boolean;
  /** For the small items of a calendar. */
  small?: boolean;
  /** Of the ring while it isn't done, for a list that tells items apart by color. */
  color?: string;
  onToggle: () => void;
}) {
  const { done } = props;
  const canceled = !done && props.canceled;
  return (
    <button
      type="button"
      data-row-action="complete"
      aria-label={
        canceled
          ? `Canceled — mark "${props.title}" as complete`
          : `Mark "${props.title}" as ${done ? "incomplete" : "complete"}`
      }
      title={canceled ? "Canceled — mark as done" : done ? "Mark as not done" : "Mark as done"}
      onClick={(e) => {
        e.stopPropagation();
        props.onToggle();
      }}
      className={`group/complete relative z-10 shrink-0 rounded-full focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent ${
        props.small ? "-m-1 p-1" : "-m-1.5 p-1.5 pointer-coarse:-m-2.5 pointer-coarse:p-2.5"
      }`}
    >
      <span
        style={props.color ? ({ "--ring": props.color } as CSSProperties) : undefined}
        className={`flex items-center justify-center rounded-full border transition-colors ${
          props.small ? "h-3.5 w-3.5" : "h-4.5 w-4.5"
        } ${
          done
            ? "border-success bg-success text-surface-base forced-colors:border-[Highlight] forced-colors:bg-[Highlight] forced-colors:text-[HighlightText]"
            : canceled
              ? "border-border-strong bg-border-strong text-ink-primary forced-colors:border-[ButtonText]"
              : `group-hover/complete:border-success group-hover/complete:text-success forced-colors:border-[ButtonText] ${
                  props.color ? "border-(color:--ring)" : "border-ink-muted/60"
                }`
        }`}
      >
        {canceled ? (
          <X className="h-2/3 w-2/3" strokeWidth={3} />
        ) : done ? (
          <Check className="h-2/3 w-2/3" strokeWidth={3} />
        ) : (
          <Check
            className="hidden h-2/3 w-2/3 not-forced-colors:group-hover/complete:block"
            strokeWidth={3}
          />
        )}
      </span>
    </button>
  );
}

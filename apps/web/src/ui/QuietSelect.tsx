import { ChevronDown } from "lucide-react";
import { type ComponentProps, useEffect, useRef } from "react";
import { QUIET_FIELD } from "./fieldStyles.ts";

/** One of a few choices, that doesn't look like a field until someone gets to it. */
export function QuietSelect({
  isEmpty,
  opensItself = false,
  ...select
}: Omit<ComponentProps<"select">, "className" | "ref"> & {
  /** Nothing is chosen, so it stays in the background. */
  isEmpty?: boolean;
  /** Someone has just asked for it, and a click fewer is enough. */
  opensItself?: boolean;
}) {
  const ref = useRef<HTMLSelectElement | null>(null);
  useEffect(() => {
    if (!opensItself) return;
    ref.current?.focus();
    try {
      ref.current?.showPicker?.();
    } catch {
      // Not every browser lets a page do this
    }
  }, [opensItself]);

  return (
    <span className="group/select relative block min-w-0">
      <select
        ref={ref}
        {...select}
        className={`${QUIET_FIELD} w-full truncate pr-6 *:text-ink-primary pointer-coarse:py-2 ${
          isEmpty ? "text-ink-muted" : ""
        }`}
      />
      <ChevronDown
        aria-hidden="true"
        className="pointer-events-none absolute top-1/2 right-1.5 h-3.5 w-3.5 -translate-y-1/2 text-ink-muted opacity-0 group-focus-within/select:opacity-100 group-hover/select:opacity-100 pointer-coarse:opacity-100"
      />
    </span>
  );
}

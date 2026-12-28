import type { FieldChange } from "@b4work/contracts";
import { Search } from "lucide-react";
import { useEffect, useState } from "react";
import { formatHumanDateKey } from "../lib/date.ts";
import { Bidi } from "../ui/BidiText.tsx";

export function UndoneTag() {
  return (
    <span className="ml-2 rounded bg-surface-card px-1.5 py-0.5 text-2xs text-ink-secondary">
      Undone
    </span>
  );
}

export function NewTag() {
  return (
    <span className="ml-2 rounded bg-accent/15 px-1.5 py-0.5 text-2xs font-medium text-accent forced-colors:border forced-colors:border-[Highlight] forced-colors:text-[Highlight]">
      New
    </span>
  );
}

export function RedactedTag() {
  return <span className="ml-1.5 text-xs text-ink-muted">(removed from history)</span>;
}

/** Days come as "2026-12-24", and links, names and other texts as they are. */
function inWords(value: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? formatHumanDateKey(value) : value;
}

/** "Status: Todo → Done", for each field. */
export function FieldChanges(props: { changes: readonly FieldChange[]; max?: number }) {
  const { changes, max = changes.length } = props;
  if (changes.length === 0) return null;
  return (
    <ul className="flex flex-wrap gap-x-4 gap-y-0.5 text-xs text-ink-secondary">
      {changes.slice(0, max).map(({ field, label, before, after }) => (
        <li key={field} className="min-w-0 break-words">
          <Bidi className="b4-bidi">{label}</Bidi>:{" "}
          {before !== null && (
            <>
              <Bidi className="b4-bidi">{inWords(before)}</Bidi> →{" "}
            </>
          )}
          <span className="text-ink-primary">
            {after === null ? "none" : <Bidi className="b4-bidi">{inWords(after)}</Bidi>}
          </span>
        </li>
      ))}
      {changes.length > max && <li>and {changes.length - max} more</li>}
    </ul>
  );
}

/** Picks one kind of thing, or all of them with an empty value. */
export function KindSelect(props: {
  label: string;
  value: string;
  options: ReadonlyArray<{ value: string; label: string }>;
  onChange: (value: string) => void;
}) {
  return (
    <select
      aria-label={props.label}
      value={props.value}
      onChange={(e) => props.onChange(e.target.value)}
      className="rounded-md border border-border-subtle bg-surface-elevated px-2.5 py-1.5 text-xs text-ink-primary focus-visible:outline-hidden focus-visible:border-accent"
    >
      <option value="">Everything</option>
      {props.options.map(({ value, label }) => (
        <option key={value} value={value}>
          {label}
        </option>
      ))}
    </select>
  );
}

/** Searches after a short pause in typing. `onSearch` has to stay the same between renders. */
export function SearchBox(props: { label: string; onSearch: (text: string) => void }) {
  const [text, setText] = useState("");
  const { onSearch } = props;

  useEffect(() => {
    const timer = setTimeout(() => onSearch(text.trim()), 180);
    return () => clearTimeout(timer);
  }, [text, onSearch]);

  return (
    <div className="relative min-w-40 flex-1">
      <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-ink-muted" />
      <input
        type="search"
        dir="auto"
        aria-label={props.label}
        placeholder="Search"
        value={text}
        onChange={(e) => setText(e.target.value)}
        className="w-full rounded-md border border-border-subtle bg-surface-elevated py-1.5 pr-2.5 pl-8 text-xs text-ink-primary placeholder:text-ink-muted focus-visible:outline-hidden focus-visible:border-accent"
      />
    </div>
  );
}

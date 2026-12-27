import { type ReactNode, useEffect, useRef, useState } from "react";

const FIRST_DAY = "1900-01-01";
const LAST_DAY = "2100-12-31";

/**
 * A day, to pick from the browser's calendar or to type. A picked one counts right away, and a typed
 * one when someone is done with it, because on the way to 2026 the year is 0002. Escape takes it back.
 */
export function DateField(props: {
  id?: string;
  "aria-label"?: string;
  /** Such as "2026-12-24", or nothing. */
  value: string;
  onCommit: (dateKey: string | null) => void;
  /** Says the day in words until someone gets to the field, such as "Tomorrow". */
  words?: ReactNode;
  className?: string;
}) {
  const { value, onCommit, words, className = "" } = props;
  const [draft, setDraft] = useState<string | null>(null);
  /** The last day that counts. The page may still show the one before. */
  const committedRef = useRef(value);
  const hasTypedRef = useRef(false);
  const givesUpRef = useRef(false);
  const isMouseRef = useRef(false);

  useEffect(() => {
    committedRef.current = value;
  }, [value]);

  function commit(dateKey: string): void {
    if (dateKey === committedRef.current) return;
    if (dateKey !== "" && (dateKey < FIRST_DAY || dateKey > LAST_DAY)) return;
    committedRef.current = dateKey;
    onCommit(dateKey || null);
  }

  const input = (
    <input
      id={props.id}
      aria-label={props["aria-label"]}
      type="date"
      min={FIRST_DAY}
      max={LAST_DAY}
      value={draft ?? value}
      onPointerDown={(event) => {
        hasTypedRef.current = false;
        isMouseRef.current = event.pointerType === "mouse";
      }}
      onClick={(event) => {
        try {
          event.currentTarget.showPicker?.(); // Not every browser does this by itself
        } catch {
          // Then someone has to type it
        }
      }}
      onChange={(event) => {
        const input = event.currentTarget;
        setDraft(input.value);
        if (hasTypedRef.current) return;
        commit(input.value);
        // Back to the words. On a phone the calendar stays open, for those who still look around.
        if (words !== undefined && isMouseRef.current) input.blur();
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === "Escape") {
          event.preventDefault();
          givesUpRef.current = event.key === "Escape";
          event.currentTarget.blur();
        } else if (event.key !== "Tab") {
          hasTypedRef.current = true;
        }
      }}
      onBlur={(event) => {
        const input = event.currentTarget;
        // Without its year, a date is none, but that doesn't mean that there should be none
        if (givesUpRef.current || input.validity?.badInput) input.value = value;
        else commit(input.value);
        givesUpRef.current = false;
        hasTypedRef.current = false;
        isMouseRef.current = false;
        setDraft(null);
      }}
      className={words === undefined ? className : `peer b4-day-in-words w-full ${className}`}
    />
  );
  if (words === undefined) return input;
  return (
    <span className="relative block min-w-0">
      {input}
      <span
        aria-hidden="true"
        className={`pointer-events-none absolute inset-x-[7px] top-1/2 -translate-y-1/2 truncate text-xs peer-focus:hidden ${
          value ? "" : "text-ink-muted"
        }`}
      >
        {words}
      </span>
    </span>
  );
}

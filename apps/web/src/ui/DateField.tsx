import { Calendar } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";

const FIRST_DAY = "1900-01-01";
const LAST_DAY = "2100-12-31";

/**
 * A day, to pick from the browser's calendar or to type. Clicking the field puts the cursor there so
 * typed digits go into it, and the calendar button at the end opens the picker. A picked day counts
 * right away, and a typed one when someone is done with it, because on the way to 2026 the year is
 * 0002. Escape takes it back.
 */
export function DateField(props: {
  id?: string;
  "aria-label"?: string;
  /** Names the calendar button when a caller needs a specific label. */
  pickerLabel?: string;
  /** Such as "2026-12-24", or nothing. */
  value: string;
  onCommit: (dateKey: string | null) => void;
  /** Says the day in words until someone gets to the field, such as "Tomorrow". */
  words?: ReactNode;
  /** Someone has just asked for this field, so put the cursor there. */
  opensItself?: boolean;
  className?: string;
}) {
  const { value, onCommit, words, opensItself = false, className = "", pickerLabel } = props;
  const [draft, setDraft] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  /** The last day that counts. The page may still show the one before. */
  const committedRef = useRef(value);
  const hasTypedRef = useRef(false);
  const givesUpRef = useRef(false);
  const isMouseRef = useRef(false);
  const pickerPointerTypeRef = useRef("");

  useEffect(() => {
    committedRef.current = value;
  }, [value]);

  useEffect(() => {
    if (opensItself) inputRef.current?.focus();
  }, [opensItself]);

  function commit(dateKey: string): boolean {
    if (dateKey === committedRef.current) return true;
    if (dateKey !== "" && (dateKey < FIRST_DAY || dateKey > LAST_DAY)) return false;
    committedRef.current = dateKey;
    onCommit(dateKey || null);
    return true;
  }

  function openPicker(isMouse: boolean): void {
    const input = inputRef.current;
    if (!input) return;
    hasTypedRef.current = false;
    isMouseRef.current = isMouse;
    input.focus();
    try {
      input.showPicker?.();
    } catch {
      // If the browser won't open its calendar, the field is focused so someone can still type
    }
  }

  const hasWords = words !== undefined;

  return (
    <span className="group/date relative block min-w-0">
      <input
        ref={inputRef}
        id={props.id}
        aria-label={props["aria-label"]}
        type="date"
        min={FIRST_DAY}
        max={LAST_DAY}
        value={draft ?? value}
        onFocus={() => {
          committedRef.current = value;
        }}
        onPointerDown={(event) => {
          hasTypedRef.current = false;
          isMouseRef.current = event.pointerType === "mouse";
        }}
        onMouseDown={(event) => {
          // While words cover the segments, a click shouldn't land blindly on the hidden day or year
          if (hasWords && isMouseRef.current && document.activeElement !== event.currentTarget) {
            event.preventDefault();
            event.currentTarget.focus();
          }
        }}
        onChange={(event) => {
          const input = event.currentTarget;
          if (document.activeElement === input) setDraft(input.value);
          if (hasTypedRef.current) return;
          commit(input.value);
          // Back to the words. On a phone the calendar stays open, for those who still look around.
          if (hasWords && isMouseRef.current) input.blur();
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === "Escape") {
            event.preventDefault();
            givesUpRef.current = event.key === "Escape";
            event.currentTarget.blur();
          } else if (event.key === " ") {
            // Space opens the browser's own calendar, so picking there should save right away
            hasTypedRef.current = false;
          } else if (event.key !== "Tab") {
            hasTypedRef.current = true;
          }
        }}
        onBlur={(event) => {
          const input = event.currentTarget;
          // Without its year, a date is none, but that doesn't mean that there should be none
          if (givesUpRef.current || input.validity?.badInput || !commit(input.value)) {
            input.value = value;
          }
          givesUpRef.current = false;
          hasTypedRef.current = false;
          isMouseRef.current = false;
          setDraft(null);
        }}
        className={`b4-date-input block pr-7 ${
          hasWords ? `peer b4-day-in-words w-full ${className}` : className
        }`}
      />
      {hasWords && (
        <span
          aria-hidden="true"
          className={`pointer-events-none absolute top-1/2 right-[7px] left-[7px] -translate-y-1/2 truncate text-xs peer-focus:hidden group-hover/date:right-7 group-focus-within/date:right-7 pointer-coarse:right-7 ${
            value ? "" : "text-ink-muted"
          }`}
        >
          {words}
        </span>
      )}
      <button
        type="button"
        aria-label={pickerLabel ?? "Open calendar"}
        title="Open calendar"
        onPointerDown={(event) => {
          pickerPointerTypeRef.current = event.pointerType;
        }}
        onBlur={() => {
          pickerPointerTypeRef.current = "";
        }}
        onClick={(event) => {
          const pointerType = pickerPointerTypeRef.current;
          pickerPointerTypeRef.current = "";
          const isMouse = pointerType !== "" ? pointerType === "mouse" : event.detail > 0;
          openPicker(isMouse);
        }}
        className={`absolute top-1/2 right-1 inline-flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded text-ink-muted transition-colors focus-visible:outline-hidden hover:bg-surface-hover hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent ${
          hasWords
            ? "opacity-0 group-hover/date:opacity-100 group-focus-within/date:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
            : ""
        }`}
      >
        <Calendar className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    </span>
  );
}

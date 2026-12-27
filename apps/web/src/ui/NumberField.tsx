import { useEffect, useId, useRef, useState } from "react";
import {
  formatNumberDisplay,
  formatNumberError,
  type NumberParseErrorReason,
  parseNumber,
} from "../lib/numbers.ts";
import { QUIET_FIELD } from "./fieldStyles.ts";

interface ErrorState {
  raw: string;
  reason: NumberParseErrorReason;
}

/**
 * A quiet field for a custom Number value. Uses a plain text input with `inputMode="decimal"` so
 * scrolling never changes the amount, reads locale separators and optional currency/unit itself,
 * refuses invalid text without touching the saved number, and keeps focus on Enter so Escape still
 * brings the saved amount back.
 */
export function NumberField(props: {
  id?: string;
  "aria-label"?: string;
  value: number | null | undefined;
  placeholder?: string;
  /** Compact table cells are narrow and right-aligned, so they show a shorter message. */
  compact?: boolean;
  /** Someone has just asked for this field, so put the cursor there. */
  opensItself?: boolean;
  onSave: (value: number | null) => Promise<unknown>;
  className?: string;
}) {
  const {
    id,
    value,
    placeholder,
    compact = false,
    opensItself = false,
    onSave,
    className = "",
  } = props;
  const savedValue = typeof value === "number" && Number.isFinite(value) ? value : null;
  const savedDisplay = savedValue === null ? "" : formatNumberDisplay(savedValue);

  const [shown, setShown] = useState<string | null>(null);
  const [error, setError] = useState<ErrorState | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const draftRef = useRef<string | null>(null);
  const savedValueRef = useRef(savedValue);
  const onSaveRef = useRef(onSave);
  const saveSeqRef = useRef(0);
  const isGoneRef = useRef(false);
  const errorId = useId();

  useEffect(() => {
    if (opensItself) inputRef.current?.focus();
  }, [opensItself]);

  useEffect(() => {
    savedValueRef.current = savedValue;
    onSaveRef.current = onSave;
  });

  function commit(): boolean {
    const draft = draftRef.current;
    if (draft === null) return true;

    const parsed = parseNumber(draft);
    if (!parsed.ok) {
      if (!isGoneRef.current) {
        setError({ raw: draft, reason: parsed.reason });
      }
      return false;
    }

    draftRef.current = null;
    if (!isGoneRef.current) setError(null);

    if (parsed.value === savedValueRef.current) {
      if (!isGoneRef.current) setShown(null);
      return true;
    }

    const seq = ++saveSeqRef.current;
    if (!isGoneRef.current) {
      setShown(parsed.value === null ? "" : formatNumberDisplay(parsed.value));
    }
    const clearShown = () => {
      if (!isGoneRef.current && draftRef.current === null && saveSeqRef.current === seq) {
        setShown(null);
      }
    };
    onSaveRef.current(parsed.value).then(clearShown, clearShown);
    return true;
  }

  function cancel(): void {
    saveSeqRef.current += 1;
    draftRef.current = null;
    setShown(null);
    setError(null);
  }

  const commitRef = useRef(commit);
  useEffect(() => {
    commitRef.current = commit;
  });

  useEffect(() => {
    const onHide = () => {
      commitRef.current();
    };
    window.addEventListener("pagehide", onHide);
    isGoneRef.current = false;
    return () => {
      window.removeEventListener("pagehide", onHide);
      isGoneRef.current = true;
      commitRef.current();
    };
  }, []);

  const errorMessage = error
    ? formatNumberError(error.raw, error.reason, savedDisplay, compact)
    : null;

  return (
    <div className="min-w-0 flex-1 space-y-0.5">
      <input
        ref={inputRef}
        id={id}
        aria-label={props["aria-label"]}
        aria-invalid={errorMessage ? true : undefined}
        aria-describedby={errorMessage ? errorId : undefined}
        type="text"
        inputMode="decimal"
        placeholder={placeholder}
        value={shown ?? savedDisplay}
        onChange={(event) => {
          const next = event.target.value;
          draftRef.current = next;
          setShown(next);
          if (error) setError(null);
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Escape") {
            event.preventDefault();
            cancel();
            event.currentTarget.blur();
            return;
          }
          if (event.key === "Enter") {
            event.preventDefault();
            if (commit()) event.currentTarget.blur();
          }
        }}
        onBlur={() => {
          commit();
        }}
        className={`${QUIET_FIELD} tabular-nums ${
          compact ? "w-full min-w-0 text-right" : "w-full min-w-24"
        } ${className}`}
      />
      {errorMessage && (
        <p
          id={errorId}
          role="alert"
          className={`px-1.5 text-danger ${
            compact ? "text-right text-[11px] leading-tight" : "text-xs"
          }`}
        >
          {errorMessage}
        </p>
      )}
    </div>
  );
}

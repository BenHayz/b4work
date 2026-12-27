import {
  type ChangeEvent,
  type ComponentProps,
  type KeyboardEvent,
  useEffect,
  useId,
  useRef,
} from "react";
import { AutoGrowTextarea } from "./AutoGrowTextarea.tsx";
import { FIELD, QUIET_FIELD } from "./fieldStyles.ts";
import { LengthNotice } from "./LengthNotice.tsx";
import { useSavedText } from "./useSavedText.ts";

type Box = HTMLInputElement | HTMLTextAreaElement;

/**
 * A text that saves itself once someone is done with it. It doesn't look like a field until they get
 * to it, unless it has a frame. Escape takes back what they typed, except for a text of many lines.
 */
export function SavedInput({
  value,
  onSave,
  onProblem,
  framed,
  wraps,
  multiline,
  limit,
  limitLabel,
  type = "text",
  dir,
  opensItself = false,
  className = "",
  maxLength,
  ...input
}: Pick<
  ComponentProps<"input">,
  | "id"
  | "list"
  | "dir"
  | "aria-label"
  | "aria-describedby"
  | "aria-invalid"
  | "placeholder"
  | "maxLength"
  | "className"
> & {
  type?: "text" | "url";
  /** Someone has just asked for this field, so put the cursor there. */
  opensItself?: boolean;
  /** For a form, where every field shows that it is one. */
  framed?: boolean;
  /** Shows a longer text in full, on several lines. */
  wraps?: boolean;
  /** A text with lines of its own. */
  multiline?: boolean;
  /**
   * Soft character limit: keeps the full text, shows a `LengthNotice`, and refuses to save until
   * trimmed instead of silently cutting off pasted text via HTML `maxLength`.
   */
  limit?: number;
  /** Plain-word subject for `LengthNotice`, such as `"A description"`. */
  limitLabel?: string;
  value: string;
} & Pick<Parameters<typeof useSavedText>[0], "onSave" | "onProblem">) {
  const { text, change, cancel, finish } = useSavedText({ value, limit, onSave, onProblem });
  const inputRef = useRef<HTMLInputElement | null>(null);
  const noticeId = useId();
  useEffect(() => {
    if (opensItself) inputRef.current?.focus();
  }, [opensItself]);
  const length = text.trim().length;
  const isTooLong = limit !== undefined && length > limit;
  const isInvalid = Boolean(input["aria-invalid"]) || isTooLong;
  const showsNotice = limit !== undefined && length >= Math.floor(limit * 0.85);
  const describedBy =
    [input["aria-describedby"], showsNotice ? noticeId : undefined].filter(Boolean).join(" ") ||
    undefined;

  const resolvedDir = dir ?? (type === "url" ? "ltr" : "auto");
  const box = {
    ...input,
    dir: resolvedDir,
    ...(limit === undefined && maxLength !== undefined ? { maxLength } : {}),
    "aria-describedby": describedBy,
    "aria-invalid": isInvalid || input["aria-invalid"],
    value: text,
    onChange: (event: ChangeEvent<Box>) =>
      change(wraps ? event.target.value.replaceAll(/\s*\n\s*/g, " ") : event.target.value),
    onKeyDown: (event: KeyboardEvent<Box>) => {
      if (multiline || event.nativeEvent.isComposing) return;
      if (event.key !== "Enter" && event.key !== "Escape") return;
      event.preventDefault();
      if (event.key === "Escape") cancel();
      else if (isTooLong) return;
      event.currentTarget.blur();
    },
    onBlur: () => {
      finish();
    },
  };
  const control =
    !wraps && !multiline ? (
      <input
        ref={inputRef}
        type={type}
        {...box}
        className={`${framed ? FIELD : QUIET_FIELD} ${className}`}
      />
    ) : (
      <AutoGrowTextarea
        {...box}
        className={`border text-xs ${
          framed
            ? `rounded-md bg-surface-base text-ink-primary *:px-2.5 *:py-1.5 after:px-2.5 after:py-1.5 ${
                isInvalid
                  ? "border-danger focus-within:border-danger"
                  : "border-border-subtle focus-within:border-accent"
              }`
            : `rounded *:px-1.5 *:py-1 after:px-1.5 after:py-1 ${
                isInvalid
                  ? "border-danger focus-within:border-danger focus-within:bg-surface-card"
                  : "border-transparent hover:border-border-strong hover:bg-surface-card focus-within:border-accent focus-within:bg-surface-card"
              }`
        } ${className}`}
      />
    );
  if (limit === undefined) return control;
  return (
    <div className="min-w-0 flex-1 space-y-1">
      {control}
      <LengthNotice id={noticeId} length={length} max={limit} label={limitLabel} />
    </div>
  );
}

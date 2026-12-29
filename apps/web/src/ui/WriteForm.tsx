import type { ReactNode } from "react";
import type { LinkSuggestionConfig } from "../lib/useLinkSuggestions.ts";
import type { Purpose, Writing } from "../lib/useWriting.ts";
import { AddFilesButton } from "./AddFilesButton.tsx";
import { AutoGrowTextarea } from "./AutoGrowTextarea.tsx";
import { LengthNotice } from "./LengthNotice.tsx";
import { useTextareaLinkSuggestions } from "./TextareaLinkSuggestions.tsx";

/** What someone should know before they send a text that was for something else. */
const NEWS: Record<Purpose, string> = {
  answer: "Something new waits for your answer. Check that your text fits.",
  message: "An agent has this now, and gets what you send.",
  note: "Nobody waits for this anymore, so it becomes a comment.",
};

/** A box to write on an item. */
export function WriteForm(props: {
  writing: Writing;
  name: string;
  hint: string;
  autoFocus?: boolean;
  /** Enables `[[` autocomplete for pages and items while writing. */
  links?: LinkSuggestionConfig;
  /** The background of the box. */
  className: string;
  onEscape: (box: HTMLTextAreaElement) => void;
  /** What the main button does, and the keyboard. */
  onSend: () => void;
  /** The ways to send it. The main one submits the form. */
  children: ReactNode;
}) {
  const { writing } = props;
  const { files } = writing;
  const length = writing.text.trim().length;
  const linkSuggestions = useTextareaLinkSuggestions({
    value: writing.text,
    onChange: writing.write,
    boxRef: writing.boxRef,
    enabled: Boolean(props.links),
    config: props.links ?? { canLinkPages: false, canLinkItems: false },
  });

  return (
    <form
      className="space-y-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (!writing.isTooLong) props.onSend();
      }}
    >
      <div className="relative">
        <AutoGrowTextarea
          ref={writing.boxRef}
          autoFocus={props.autoFocus}
          aria-label={props.name}
          aria-invalid={writing.isTooLong || undefined}
          {...linkSuggestions.ariaProps}
          {...files.dropZone}
          onPaste={files.onPaste}
          value={writing.text}
          onChange={(event) => {
            writing.write(event.target.value);
            linkSuggestions.syncCaret(event.currentTarget);
          }}
          onSelect={(event) => linkSuggestions.syncCaret(event.currentTarget)}
          onClick={(event) => linkSuggestions.syncCaret(event.currentTarget)}
          onBlur={linkSuggestions.onBlur}
          onKeyDown={(event) => {
            if (linkSuggestions.onKeyDown(event)) return;
            const box = event.currentTarget;
            if (event.key === "Escape") {
              event.preventDefault(); // So that a panel around it stays open
              props.onEscape(box);
            } else if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
              event.preventDefault();
              if (writing.isTooLong) return;
              // Shows what it would do now, and leaves the rest to one more key
              const main = box.form?.querySelector<HTMLButtonElement>("button[type=submit]");
              if (writing.hasNewPurpose) main?.focus();
              else props.onSend();
            }
          }}
          placeholder={props.hint}
          className={`rounded-lg border text-sm text-ink-primary *:min-h-16 *:px-3 *:py-2 after:px-3 after:py-2 ${
            writing.isTooLong
              ? "border-danger focus-within:border-danger"
              : "border-border-subtle focus-within:border-accent"
          } ${props.className}`}
        />
        {linkSuggestions.popover}
      </div>
      <LengthNotice length={length} max={writing.maxLength} label="A comment" />
      {writing.hasNewPurpose && (
        <output className="block text-xs text-warning">{NEWS[writing.purpose]}</output>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <span className="mr-auto flex min-w-0 items-center gap-1">
          <AddFilesButton files={files} />
        </span>
        {props.children}
      </div>
    </form>
  );
}

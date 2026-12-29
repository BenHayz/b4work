import { useEffect, useRef, useState } from "react";
import { explainError } from "../lib/api.ts";
import { hasMod, resolveShortcutKey } from "../lib/shortcuts.ts";
import { PRIMARY_BUTTON, QUIET_BUTTON, SECONDARY_BUTTON } from "../ui/buttonStyles.ts";

interface RawMarkdownRecoveryProps {
  label: string;
  value: string;
  title?: string;
  message?: string;
  compact?: boolean;
  onSave: (markdown: string) => Promise<unknown>;
  onRetry: () => void;
}

/**
 * Plain-text Markdown recovery shown when the formatted editor cannot open a text, letting the
 * user inspect, repair, or clear the raw Markdown directly without losing the page or notes.
 */
export function RawMarkdownRecovery(props: RawMarkdownRecoveryProps) {
  const {
    label,
    value,
    title = "This text can't be shown with its formatting",
    message = "Something went wrong while showing the formatted text. You can repair or clear the Markdown below and save.",
    compact = false,
    onSave,
    onRetry,
  } = props;

  const [rawText, setRawText] = useState(value);
  const [lastSynced, setLastSynced] = useState(value);
  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  if (value !== lastSynced) {
    setLastSynced(value);
    if (rawText === lastSynced) {
      setRawText(value);
    }
  }

  const isDirty = rawText !== value;
  const canSave = isDirty || saveError !== null;

  async function handleSave() {
    if (!canSave || isSaving) return;
    setIsSaving(true);
    setSaveError(null);
    try {
      await onSave(rawText);
      if (isMountedRef.current) {
        setIsSaving(false);
        onRetry();
      }
    } catch (err) {
      if (isMountedRef.current) {
        setIsSaving(false);
        setSaveError(explainError(err, "Could not save your changes."));
      }
    }
  }

  function handleDiscard() {
    setRawText(value);
    setSaveError(null);
  }

  return (
    <div
      role="alert"
      className="space-y-3 rounded-lg border border-warning/50 bg-surface-elevated p-4"
    >
      <div className="space-y-1">
        <h2 className="text-sm font-semibold text-ink-primary">{title}</h2>
        <p className="text-xs text-ink-secondary">{message}</p>
      </div>
      <textarea
        dir="auto"
        aria-label={`${label}, as Markdown`}
        rows={compact ? 8 : 14}
        value={rawText}
        onChange={(event) => {
          setRawText(event.target.value);
          setSaveError(null);
        }}
        onKeyDown={(event) => {
          if (hasMod(event) && !event.shiftKey && resolveShortcutKey(event) === "s") {
            event.preventDefault();
            void handleSave();
          }
        }}
        className="b4-bidi w-full resize-y rounded-md border border-border-subtle bg-surface-base p-3 font-mono text-compact leading-relaxed text-ink-primary focus-visible:outline-hidden focus-visible:border-border-strong focus-visible:ring-2 focus-visible:ring-accent"
      />
      {saveError && (
        <p role="alert" className="text-xs text-danger">
          {saveError}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={!canSave || isSaving}
          onClick={() => void handleSave()}
          className={PRIMARY_BUTTON}
        >
          {isSaving ? "Saving…" : "Save"}
        </button>
        {isDirty && (
          <button
            type="button"
            disabled={isSaving}
            onClick={handleDiscard}
            className={QUIET_BUTTON}
          >
            Discard
          </button>
        )}
        <button type="button" disabled={isSaving} onClick={onRetry} className={SECONDARY_BUTTON}>
          Try again
        </button>
      </div>
    </div>
  );
}

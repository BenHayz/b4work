import { ChevronDown, ChevronUp, X } from "lucide-react";
import { type KeyboardEvent, useEffect, useLayoutEffect, useRef } from "react";
import { isApplePlatform, shortcutLabel } from "../lib/platform.ts";
import { hasMod, matchesShortcut, resolveShortcutKey } from "../lib/shortcuts.ts";
import { TOOL_BUTTON } from "../ui/buttonStyles.ts";
import { isModalOpen } from "../ui/useModal.ts";

export interface EditorFindBarProps {
  query: string;
  replacement: string;
  matchCase: boolean;
  /** 1-based index of the current match when `totalMatches > 0`, otherwise 0. */
  activeMatch: number;
  totalMatches: number;
  /** Transient replacement confirmation such as "12 replaced". */
  statusMessage: string | null;
  readOnly?: boolean;
  focusTick: number;
  onQueryChange: (query: string) => void;
  onReplacementChange: (replacement: string) => void;
  onToggleMatchCase: () => void;
  onNext: () => void;
  onPrevious: () => void;
  onReplace: () => void;
  onReplaceAll: () => void;
  onUndo?: () => void;
  onRedo?: () => void;
  onClose: () => void;
}

const INPUT =
  "min-w-0 flex-1 rounded-md border border-border-subtle bg-surface-base px-2 py-1 text-xs text-ink-primary focus-visible:border-accent focus-visible:outline-hidden placeholder:text-ink-muted [&::-webkit-search-cancel-button]:hidden";

const ACTION =
  "inline-flex min-h-7 shrink-0 items-center justify-center rounded-md border border-border-subtle bg-surface-card px-2 py-1 text-xs font-medium text-ink-primary transition-colors hover:border-border-strong hover:bg-surface-hover focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-40";

/** Inline Find & replace bar inside the page and item-notes editor. */
export function EditorFindBar(props: EditorFindBarProps) {
  const {
    query,
    replacement,
    matchCase,
    activeMatch,
    totalMatches,
    statusMessage,
    readOnly = false,
    focusTick,
    onClose,
  } = props;

  const barRef = useRef<HTMLDivElement | null>(null);
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const handledFocusTickRef = useRef(0);

  useLayoutEffect(() => {
    if (focusTick === handledFocusTickRef.current) return;
    handledFocusTickRef.current = focusTick;
    findInputRef.current?.focus();
    findInputRef.current?.select();
  }, [focusTick]);

  // Escape closes the bar even if the user clicked back into the page outside the editor frame,
  // unless the app-wide find bar, another item panel, an overlay panel, or another editor owns it.
  useEffect(() => {
    const onWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isModalOpen()) return;
      if (document.querySelector('[data-find-bar="app"]') !== null) return;
      const bar = barRef.current;
      if (!bar) return;
      const barPanel = bar.closest("[data-item-panel]");
      const targetPanel =
        event.target instanceof Element ? event.target.closest("[data-item-panel]") : null;
      const activePanel =
        document.activeElement instanceof Element
          ? document.activeElement.closest("[data-item-panel]")
          : null;
      const focusedPanel = targetPanel ?? activePanel;
      if (focusedPanel && focusedPanel !== barPanel) return;
      if (!barPanel && document.querySelector('[data-item-panel][data-overlay="true"]')) return;
      const barFrame = bar.closest("[data-editor-frame]");
      const targetFrame =
        event.target instanceof Element ? event.target.closest("[data-editor-frame]") : null;
      const activeFrame =
        document.activeElement instanceof Element
          ? document.activeElement.closest("[data-editor-frame]")
          : null;
      const focusedFrame = targetFrame ?? activeFrame;
      if (focusedFrame && barFrame && focusedFrame !== barFrame) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  }, [onClose]);

  const hasQuery = query.length > 0;
  const noMatches = hasQuery && totalMatches === 0;
  const countText = !hasQuery
    ? ""
    : totalMatches === 0
      ? "No matches"
      : `${activeMatch} of ${totalMatches}`;

  function focusFindInput(): void {
    findInputRef.current?.focus();
    findInputRef.current?.select();
  }

  function onBarKeyDown(event: KeyboardEvent<HTMLElement>): void {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    const key = resolveShortcutKey(event);
    if (hasMod(event) && !event.altKey && !event.shiftKey && key === "f") {
      event.preventDefault();
      event.stopPropagation();
      focusFindInput();
      return;
    }
    if (hasMod(event) && !event.altKey && key === "g") {
      event.preventDefault();
      event.stopPropagation();
      if (event.shiftKey) props.onPrevious();
      else props.onNext();
      return;
    }
    // Keep text inputs' own undo, but let ⌘Z on Replace / Replace all buttons undo the text change
    const inInput = event.target instanceof HTMLInputElement;
    if (!inInput) {
      if (matchesShortcut(event, "mod+Z")) {
        event.preventDefault();
        event.stopPropagation();
        props.onUndo?.();
        return;
      }
      const isRedo =
        matchesShortcut(event, "mod+shift+Z") ||
        (!isApplePlatform() && matchesShortcut(event, "mod+Y"));
      if (isRedo) {
        event.preventDefault();
        event.stopPropagation();
        props.onRedo?.();
      }
    }
  }

  return (
    // biome-ignore lint/a11y/useSemanticElements: <search> is unrecognized by happy-dom / older ARIA query maps
    <div
      ref={barRef}
      role="search"
      data-find-bar="editor"
      aria-label={readOnly ? "Find in text" : "Find and replace"}
      onKeyDown={onBarKeyDown}
      className="space-y-1.5 border-b border-border-subtle bg-surface-card/70 px-2.5 py-2 text-xs"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <input
          ref={findInputRef}
          type="search"
          dir="auto"
          aria-label="Find"
          placeholder="Find…"
          value={query}
          onChange={(event) => props.onQueryChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Enter" && hasQuery) {
              event.preventDefault();
              if (event.shiftKey) props.onPrevious();
              else props.onNext();
            }
          }}
          className={INPUT}
        />
        <button
          type="button"
          aria-label="Match capital letters"
          title="Match capital letters"
          aria-pressed={matchCase}
          onClick={props.onToggleMatchCase}
          className={`${TOOL_BUTTON} font-medium`}
        >
          Aa
        </button>
        {hasQuery && (
          <output
            aria-live="polite"
            className={`shrink-0 px-1 text-xs tabular-nums ${noMatches ? "text-danger" : "text-ink-muted"}`}
          >
            {countText}
          </output>
        )}
        <button
          type="button"
          aria-label="Previous match"
          title={`Previous match (${shortcutLabel("G", { shift: true })})`}
          disabled={totalMatches === 0}
          onClick={props.onPrevious}
          className={TOOL_BUTTON}
        >
          <ChevronUp className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          aria-label="Next match"
          title={`Next match (${shortcutLabel("G")})`}
          disabled={totalMatches === 0}
          onClick={props.onNext}
          className={TOOL_BUTTON}
        >
          <ChevronDown className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          aria-label="Close find and replace"
          title="Close (Esc)"
          onClick={onClose}
          className={TOOL_BUTTON}
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {!readOnly && (
        <div className="flex flex-wrap items-center gap-1.5">
          <input
            type="text"
            dir="auto"
            aria-label="Replace with"
            placeholder="Replace with…"
            value={replacement}
            onChange={(event) => props.onReplacementChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Enter" && totalMatches > 0) {
                event.preventDefault();
                props.onReplace();
              }
            }}
            className={INPUT}
          />
          <button
            type="button"
            disabled={totalMatches === 0}
            onClick={props.onReplace}
            className={ACTION}
          >
            Replace
          </button>
          <button
            type="button"
            disabled={totalMatches === 0}
            onClick={props.onReplaceAll}
            className={ACTION}
          >
            Replace all
          </button>
          {statusMessage && (
            <output
              aria-live="polite"
              className="shrink-0 px-1 text-xs tabular-nums text-ink-secondary"
            >
              {statusMessage}
            </output>
          )}
        </div>
      )}
    </div>
  );
}

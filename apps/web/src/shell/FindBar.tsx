import type { DesktopFindResult } from "@b4work/contracts/desktop";
import { ChevronDown, ChevronUp, X } from "lucide-react";
import {
  type Ref,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { isModalOpen } from "../ui/useModal.ts";

export interface FindBarHandle {
  /** Opens the bar (or focuses its input if already open). */
  open: () => void;
  /** Steps to the next or previous match, or opens the bar if nothing was searched yet. */
  step: (forward: boolean) => void;
  /** Closes the bar without moving focus if another find bar (such as the text editor's) took over. */
  close: () => void;
}

/**
 * Compact find-in-page bar for the Mac desktop app, wired to Electron's `webContents.findInPage`.
 * Keeps visible text to numeric match counts (`1/3`) so `findInPage` never matches the bar's own UI.
 */
export function FindBar({ ref }: { ref?: Ref<FindBarHandle> }) {
  const [isOpen, setIsOpen] = useState(false);
  const [focusTick, setFocusTick] = useState(0);
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<DesktopFindResult | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const handledFocusTickRef = useRef(0);
  const queryRef = useRef(query);
  queryRef.current = query;
  const isOpenRef = useRef(isOpen);
  isOpenRef.current = isOpen;

  const rememberFocus = () => {
    if (isOpenRef.current) return;
    const active = document.activeElement;
    previousFocusRef.current =
      active instanceof HTMLElement && active !== document.body ? active : null;
  };

  const requestFocus = () => {
    setFocusTick((tick) => tick + 1);
  };

  useLayoutEffect(() => {
    if (!isOpen || focusTick === handledFocusTickRef.current) return;
    handledFocusTickRef.current = focusTick;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [isOpen, focusTick]);

  const runSearch = (text: string, options: { forward?: boolean; isNew?: boolean }) => {
    const desktop = window.b4workDesktop;
    if (!desktop) return;
    if (!text) {
      setResult(null);
      void desktop.stopFindInPage();
      return;
    }
    void desktop.findInPage(text, options);
  };

  const close = useCallback(() => {
    setIsOpen(false);
    setResult(null);
    void window.b4workDesktop?.stopFindInPage();
    const previous = previousFocusRef.current;
    previousFocusRef.current = null;
    if (previous?.isConnected) previous.focus();
  }, []);

  useImperativeHandle(ref, () => ({
    open: () => {
      rememberFocus();
      let nextQuery = queryRef.current;
      if (!isOpenRef.current) {
        const picked = window.getSelection()?.toString().trim() ?? "";
        if (picked && !picked.includes("\n") && picked.length <= 100) {
          nextQuery = picked;
          setQuery(picked);
        }
      }
      setIsOpen(true);
      requestFocus();
      if (nextQuery) runSearch(nextQuery, { forward: true, isNew: true });
    },
    step: (forward) => {
      const current = queryRef.current;
      if (!current) {
        rememberFocus();
        setIsOpen(true);
        requestFocus();
        return;
      }
      const wasOpen = isOpenRef.current;
      if (!wasOpen) {
        rememberFocus();
        setIsOpen(true);
      }
      runSearch(current, { forward, isNew: !wasOpen });
    },
    close: () => {
      if (!isOpenRef.current) return;
      setIsOpen(false);
      setResult(null);
      previousFocusRef.current = null;
      void window.b4workDesktop?.stopFindInPage();
    },
  }));

  useEffect(() => {
    const desktop = window.b4workDesktop;
    if (!desktop?.onFindResult) return;
    return desktop.onFindResult((next) => {
      if (isOpenRef.current && queryRef.current) setResult(next);
    });
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isModalOpen()) return;
      event.preventDefault();
      close();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen, close]);

  useEffect(
    () => () => {
      void window.b4workDesktop?.stopFindInPage?.();
    },
    [],
  );

  if (!isOpen) return null;

  const hasQuery = query.length > 0;
  const noMatches = hasQuery && result !== null && result.matches === 0;
  const countLabel =
    result === null
      ? undefined
      : result.matches === 0
        ? "No matches"
        : `${result.activeMatch} of ${result.matches} matches`;

  return (
    <search
      data-find-bar="app"
      aria-label="Find on page"
      className="fixed top-3 right-4 z-30 flex items-center gap-1 rounded-lg border border-border-strong bg-surface-elevated p-1 pl-2.5 shadow-xl"
    >
      <input
        ref={inputRef}
        type="search"
        dir="auto"
        aria-label="Find on page"
        value={query}
        onChange={(event) => {
          const next = event.target.value;
          setQuery(next);
          if (!next) setResult(null);
          runSearch(next, { forward: true, isNew: true });
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            close();
          } else if (event.key === "Enter" && query) {
            event.preventDefault();
            runSearch(query, { forward: !event.shiftKey, isNew: false });
          }
        }}
        placeholder="Find…"
        className="w-48 bg-transparent py-1 text-xs text-ink-primary focus-visible:outline-hidden placeholder:text-ink-muted [&::-webkit-search-cancel-button]:hidden"
      />
      {hasQuery && result !== null && (
        <output
          aria-live="polite"
          aria-label={countLabel}
          className={`shrink-0 px-1.5 text-xs tabular-nums ${noMatches ? "text-danger" : "text-ink-muted"}`}
        >
          {result.activeMatch}/{result.matches}
        </output>
      )}
      <button
        type="button"
        aria-label="Previous match"
        title="Previous match (⇧⌘G)"
        disabled={!hasQuery}
        onClick={() => runSearch(query, { forward: false, isNew: false })}
        className="rounded p-1 text-ink-secondary focus-visible:outline-hidden hover:bg-surface-hover hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-40"
      >
        <ChevronUp className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        aria-label="Next match"
        title="Next match (⌘G)"
        disabled={!hasQuery}
        onClick={() => runSearch(query, { forward: true, isNew: false })}
        className="rounded p-1 text-ink-secondary focus-visible:outline-hidden hover:bg-surface-hover hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-40"
      >
        <ChevronDown className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        aria-label="Close find bar"
        title="Close (Esc)"
        onClick={close}
        className="rounded p-1 text-ink-secondary focus-visible:outline-hidden hover:bg-surface-hover hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </search>
  );
}

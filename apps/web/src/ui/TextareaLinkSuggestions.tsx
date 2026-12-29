import { formatItemMention } from "@b4work/contracts/itemMentions";
import { findActiveWikiTrigger } from "@b4work/contracts/wikiLinks";
import { CheckCircle2, Circle, FilePlus2, FileText, Hash } from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  type LinkSuggestion,
  type LinkSuggestionConfig,
  useLinkSuggestions,
} from "../lib/useLinkSuggestions.ts";
import { Bidi } from "./BidiText.tsx";

export interface TextareaLinkSuggestionState {
  isOpen: boolean;
  /** ARIA attributes to spread onto the `<textarea>` so assistive tech tracks the active option. */
  ariaProps: {
    "aria-expanded"?: boolean;
    "aria-controls"?: string;
    "aria-activedescendant"?: string;
  };
  /** Call from the textarea's `onKeyDown` before form submit / Escape handling. Returns true if consumed. */
  onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => boolean;
  /** Call on textarea `onChange`, `onSelect`, `onClick`, `onKeyUp` to keep trigger synced to the caret. */
  syncCaret: (textarea: HTMLTextAreaElement) => void;
  /** Close when focus leaves the textarea. */
  onBlur: () => void;
  /** Listbox popover to render inside a `relative` container around the textarea. */
  popover: ReactNode;
}

/**
 * Adds `[[` page + item autocomplete to a plain Markdown `<textarea>` (comments, replies, Markdown mode).
 */
export function useTextareaLinkSuggestions(options: {
  value: string;
  onChange: (next: string) => void;
  boxRef: RefObject<HTMLTextAreaElement | null>;
  config: LinkSuggestionConfig;
  enabled?: boolean;
}): TextareaLinkSuggestionState {
  const { value, onChange, boxRef, config, enabled = true } = options;
  const active = enabled && (config.canLinkPages || config.canLinkItems);
  const [caret, setCaret] = useState<number | null>(null);
  const [closedAt, setClosedAt] = useState<number | null>(null);
  const [picked, setPicked] = useState({ query: "", index: 0 });
  const listId = useId();

  const trigger = active && caret !== null ? findActiveWikiTrigger(value.slice(0, caret)) : null;
  const isDismissed = trigger !== null && closedAt === trigger.startOffset;
  const visibleTrigger = isDismissed ? null : trigger;

  const { suggestions, empty } = useLinkSuggestions(visibleTrigger?.query ?? "", {
    ...config,
    canLinkPages: Boolean(visibleTrigger) && config.canLinkPages,
    canLinkItems: Boolean(visibleTrigger) && config.canLinkItems,
  });

  const isOpen = Boolean(visibleTrigger) && (suggestions.length > 0 || Boolean(empty));
  const index =
    visibleTrigger && picked.query === visibleTrigger.query
      ? Math.min(picked.index, Math.max(0, suggestions.length - 1))
      : 0;
  const activeOptionId = isOpen && suggestions.length > 0 ? `${listId}-${index}` : undefined;
  const ariaProps: TextareaLinkSuggestionState["ariaProps"] = active
    ? {
        "aria-expanded": isOpen,
        "aria-controls": isOpen ? listId : undefined,
        "aria-activedescendant": activeOptionId,
      }
    : {};

  function applySuggestion(suggestion: LinkSuggestion) {
    if (!visibleTrigger || caret === null) return;
    const inserted =
      suggestion.kind === "item"
        ? `${formatItemMention(suggestion.title, suggestion.id)} `
        : suggestion.kind === "heading"
          ? `[[${suggestion.target}]] `
          : `[[${suggestion.title}]] `;
    const nextValue = value.slice(0, visibleTrigger.startOffset) + inserted + value.slice(caret);
    const nextCaret = visibleTrigger.startOffset + inserted.length;
    onChange(nextValue);
    setCaret(nextCaret);
    setClosedAt(null);
    requestAnimationFrame(() => {
      const box = boxRef.current;
      if (!box) return;
      box.focus();
      box.setSelectionRange(nextCaret, nextCaret);
    });
  }

  function syncCaret(textarea: HTMLTextAreaElement) {
    if (!active) return;
    const pos = textarea.selectionStart ?? textarea.value.length;
    setCaret(pos);
    const nextTrigger = findActiveWikiTrigger(textarea.value.slice(0, pos));
    if (!nextTrigger || nextTrigger.startOffset !== closedAt) {
      if (closedAt !== null && (!nextTrigger || nextTrigger.startOffset !== closedAt)) {
        setClosedAt(null);
      }
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): boolean {
    if (!isOpen || !visibleTrigger || event.nativeEvent.isComposing) return false;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setClosedAt(visibleTrigger.startOffset);
      return true;
    }
    if (suggestions.length === 0 || event.metaKey || event.ctrlKey || event.altKey) return false;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setPicked({
        query: visibleTrigger.query,
        index: (index + 1) % suggestions.length,
      });
      return true;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setPicked({
        query: visibleTrigger.query,
        index: (index - 1 + suggestions.length) % suggestions.length,
      });
      return true;
    }
    if ((event.key === "Enter" || event.key === "Tab") && !event.shiftKey) {
      const chosen = suggestions[index];
      if (!chosen) return false;
      event.preventDefault();
      event.stopPropagation();
      applySuggestion(chosen);
      return true;
    }
    return false;
  }

  const popover = isOpen ? (
    <TextareaSuggestionsList
      id={listId}
      anchorRef={boxRef}
      label={
        config.canLinkPages && config.canLinkItems
          ? "Pages and items"
          : config.canLinkPages
            ? "Pages"
            : "Items"
      }
      suggestions={suggestions}
      showKinds={config.canLinkPages && config.canLinkItems}
      index={index}
      empty={empty}
      onHover={(nextIdx) =>
        visibleTrigger && setPicked({ query: visibleTrigger.query, index: nextIdx })
      }
      onPick={applySuggestion}
    />
  ) : null;

  return {
    isOpen,
    ariaProps,
    onKeyDown,
    syncCaret,
    onBlur: () => setCaret(null),
    popover,
  };
}

function TextareaSuggestionsList(props: {
  id: string;
  anchorRef: RefObject<HTMLTextAreaElement | null>;
  label: string;
  suggestions: readonly LinkSuggestion[];
  showKinds: boolean;
  index: number;
  empty?: string;
  onHover: (index: number) => void;
  onPick: (suggestion: LinkSuggestion) => void;
}) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const [placeAbove, setPlaceAbove] = useState(false);
  const activeId = props.suggestions.length > 0 ? `${props.id}-${props.index}` : null;

  // Scroll the active option into view whenever keyboard selection changes
  useEffect(() => {
    if (!activeId) return;
    const activeEl = listRef.current?.querySelector<HTMLElement>(`[id="${activeId}"]`);
    activeEl?.scrollIntoView?.({ block: "nearest" });
  }, [activeId]);

  const updatePlacement = () => {
    const list = listRef.current;
    const anchor = props.anchorRef.current;
    if (!list || !anchor) return;
    const anchorRect = anchor.getBoundingClientRect();
    const listHeight = list.offsetHeight || list.getBoundingClientRect().height || 256;
    const spaceBelow = window.innerHeight - anchorRect.bottom;
    const spaceAbove = anchorRect.top;
    setPlaceAbove(spaceBelow < listHeight && spaceAbove > spaceBelow);
  };

  // Flip above the textarea when there isn't enough room below and more space sits above
  useLayoutEffect(() => {
    updatePlacement();
  });

  useEffect(() => {
    const onViewportChange = () => {
      const list = listRef.current;
      const anchor = props.anchorRef.current;
      if (!list || !anchor) return;
      const anchorRect = anchor.getBoundingClientRect();
      const listHeight = list.offsetHeight || list.getBoundingClientRect().height || 256;
      const spaceBelow = window.innerHeight - anchorRect.bottom;
      const spaceAbove = anchorRect.top;
      setPlaceAbove(spaceBelow < listHeight && spaceAbove > spaceBelow);
    };
    window.addEventListener("resize", onViewportChange);
    window.addEventListener("scroll", onViewportChange, true);
    return () => {
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("scroll", onViewportChange, true);
    };
  }, [props.anchorRef]);

  return (
    <div
      ref={listRef}
      id={props.id}
      role="listbox"
      aria-label={props.label}
      tabIndex={-1}
      onMouseDown={(event) => event.preventDefault()}
      className={`absolute left-0 z-30 max-h-64 w-80 max-w-full overflow-y-auto rounded-lg border border-border-strong bg-surface-elevated p-1 text-xs shadow-xl ${
        placeAbove ? "bottom-full mb-1" : "top-full mt-1"
      }`}
    >
      {props.suggestions.length === 0 && (
        <p className="px-2 py-1.5 text-ink-muted">{props.empty}</p>
      )}
      {props.suggestions.map((suggestion, each) => {
        const Icon =
          suggestion.kind === "new_page"
            ? FilePlus2
            : suggestion.kind === "heading"
              ? Hash
              : suggestion.kind === "page"
                ? FileText
                : suggestion.done
                  ? CheckCircle2
                  : Circle;
        const label =
          suggestion.kind === "new_page"
            ? `Link to a new page “${suggestion.title}”`
            : suggestion.kind === "heading"
              ? suggestion.heading
              : suggestion.title;
        const hint =
          suggestion.kind === "heading"
            ? suggestion.pageTitle
            : suggestion.kind === "item"
              ? [suggestion.spaceName, suggestion.done ? "Done" : null].filter(Boolean).join(" · ")
              : suggestion.kind === "page"
                ? [suggestion.spaceName, props.showKinds ? "Page" : null]
                    .filter(Boolean)
                    .join(" · ")
                : "";
        return (
          // biome-ignore lint/a11y/useKeyWithClickEvents: arrow keys and Enter work from the textarea
          <div
            key={suggestion.key}
            id={`${props.id}-${each}`}
            role="option"
            aria-selected={each === props.index}
            tabIndex={-1}
            onClick={() => props.onPick(suggestion)}
            onMouseMove={() => {
              if (each !== props.index) props.onHover(each);
            }}
            className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-ink-primary aria-selected:bg-surface-hover forced-colors:aria-selected:bg-[Highlight] forced-colors:aria-selected:text-[HighlightText] forced-colors:aria-selected:[&_span]:text-[HighlightText] forced-colors:aria-selected:[&_svg]:text-[HighlightText]"
          >
            <Icon className="h-3.5 w-3.5 shrink-0 text-ink-secondary" />
            <span
              className={`min-w-0 flex-1 truncate ${
                suggestion.kind === "new_page" ? "" : "b4-bidi"
              } ${suggestion.kind === "item" && suggestion.done ? "text-ink-secondary line-through" : ""}`}
            >
              {suggestion.kind === "new_page" ? (
                <>
                  Link to a new page “<Bidi>{suggestion.title}</Bidi>”
                </>
              ) : (
                label
              )}
            </span>
            {hint && <span className="b4-bidi shrink-0 text-2xs text-ink-muted">{hint}</span>}
          </div>
        );
      })}
    </div>
  );
}

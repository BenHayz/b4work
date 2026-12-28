import { sanitizeLabelColor } from "@b4work/contracts/labels";
import { Check, ChevronDown } from "lucide-react";
import {
  type CSSProperties,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { clearTrackedEditableField } from "../lib/shortcutState.ts";
import { FIELD, QUIET_FIELD } from "./fieldStyles.ts";
import { usePopover } from "./usePopover.ts";

/** Room between the popover and the edges of the window. */
const MARGIN = 8;
const GAP = 4;
const MIN_POPOVER_WIDTH = 208;
const DEFAULT_POPOVER_HEIGHT = 260;

export interface ActionPickerOption {
  value: string;
  label: string;
  /** Optional subtle text on the right, such as a count. */
  detail?: string;
  /** Optional dot in this color on the left. */
  color?: string;
  disabled?: boolean;
}

export type ActionPickerVariant = "default" | "compact" | "form" | "quiet";

const VARIANT_CLASSES: Record<Exclude<ActionPickerVariant, "quiet">, string> = {
  default:
    "inline-flex items-center justify-between gap-1.5 rounded-md border border-border-subtle bg-surface-card px-2 py-1.5 text-xs text-ink-primary transition-colors focus-visible:outline-hidden hover:border-border-strong hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-50",
  compact:
    "inline-flex max-w-36 shrink-0 items-center justify-between gap-1.5 rounded border border-border-subtle bg-surface-card px-2 py-1 text-xs text-ink-primary transition-colors focus-visible:outline-hidden hover:border-border-strong hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-50",
  form: "inline-flex max-w-48 shrink-0 items-center justify-between gap-1.5 rounded-md border border-border-subtle bg-surface-card px-2.5 py-2 text-xs font-medium text-ink-primary transition-colors focus-visible:outline-hidden hover:border-border-strong hover:bg-surface-hover focus-visible:border-accent focus-visible:ring-2 focus-visible:ring-accent/40 disabled:cursor-not-allowed disabled:opacity-50",
};

function filterOptions(
  options: readonly ActionPickerOption[],
  query: string,
): ActionPickerOption[] {
  const normalized = query.trim().toLowerCase().replaceAll(/\s+/g, " ");
  if (!normalized) return [...options];
  const words = normalized.split(" ");
  const ranked: Array<{ option: ActionPickerOption; rank: number; pos: number; order: number }> =
    [];
  for (let i = 0; i < options.length; i += 1) {
    const option = options[i];
    if (!option) continue;
    const lower = option.label.toLowerCase();
    if (!words.every((word) => lower.includes(word))) continue;
    const pos = lower.indexOf(normalized);
    const rank = lower === normalized ? 0 : lower.startsWith(normalized) ? 1 : pos >= 0 ? 2 : 3;
    ranked.push({ option, rank, pos: pos >= 0 ? pos : Number.MAX_SAFE_INTEGER, order: i });
  }
  ranked.sort((a, b) => a.rank - b.rank || a.pos - b.pos || a.order - b.order);
  return ranked.map((entry) => entry.option);
}

function firstEnabledIndex(options: readonly ActionPickerOption[], fromEnd = false): number {
  if (fromEnd) {
    for (let i = options.length - 1; i >= 0; i -= 1) {
      if (!options[i]?.disabled) return i;
    }
    return -1;
  }
  return options.findIndex((option) => !option.disabled);
}

function stepEnabledIndex(
  options: readonly ActionPickerOption[],
  current: number,
  delta: 1 | -1,
): number {
  const count = options.length;
  if (count === 0) return -1;
  for (let step = 1; step <= count; step += 1) {
    const next = (current + delta * step + count * 2) % count;
    if (!options[next]?.disabled) return next;
  }
  return -1;
}

/**
 * A searchable list under a button, for choices that act right away or change a Space.
 * Typing or pressing arrow keys never acts until someone presses Enter or clicks an option.
 */
export function ActionPicker(props: {
  /** Accessible name for the trigger (when `id` is not given) and the list. */
  label: string;
  /** Optional id for the trigger button so an external `<label htmlFor={id}>` can label it. */
  id?: string;
  /** Shown on the trigger button when `value` is not set or does not match an option. */
  placeholder: string;
  /** Current value for choice pickers (such as Space in an open item). Omit for action pickers. */
  value?: string;
  /** Mutes the trigger text in the `quiet` variant when nothing is chosen. */
  isEmpty?: boolean;
  /** Placeholder and accessible label for the search field inside the popover. */
  searchPlaceholder?: string;
  options: readonly ActionPickerOption[];
  disabled?: boolean;
  variant?: ActionPickerVariant;
  align?: "left" | "right";
  className?: string;
  onSelect: (value: string) => void;
}) {
  const {
    label,
    id,
    placeholder,
    value,
    isEmpty,
    searchPlaceholder = "Filter…",
    options,
    disabled = false,
    variant = "default",
    align = "left",
    className = "",
    onSelect,
  } = props;

  const { open, setOpen, rootRef, triggerRef, contentRef } = usePopover<HTMLDialogElement>();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const openRef = useRef(false);
  const openDirectionRef = useRef<"down" | "up">("down");
  const [typed, setTyped] = useState("");
  const [activeIndex, setActiveIndex] = useState(-1);
  const [popoverStyle, setPopoverStyle] = useState<CSSProperties>({});
  const listId = useId();

  const matches = useMemo(() => filterOptions(options, typed), [options, typed]);
  const selectedOption = useMemo(
    () => (value === undefined ? undefined : options.find((option) => option.value === value)),
    [options, value],
  );
  const buttonText = selectedOption?.label ?? placeholder;

  useEffect(() => {
    openRef.current = open;
    if (!open) {
      setTyped("");
      setActiveIndex(-1);
      openDirectionRef.current = "down";
    }
  }, [open]);

  // Keep active index on a valid enabled match whenever the popover opens or the filter changes
  useEffect(() => {
    if (!open) return;
    if (!typed.trim()) {
      if (openDirectionRef.current === "up") {
        setActiveIndex(firstEnabledIndex(matches, true));
        return;
      }
      if (value !== undefined) {
        const currentIdx = matches.findIndex(
          (option) => option.value === value && !option.disabled,
        );
        if (currentIdx >= 0) {
          setActiveIndex(currentIdx);
          return;
        }
      }
    }
    setActiveIndex(firstEnabledIndex(matches, false));
  }, [open, typed, matches, value]);

  // Focus the filter input as soon as the popover mounts, placing the caret at the end
  useLayoutEffect(() => {
    if (!open) return;
    const input = inputRef.current;
    if (!input) return;
    input.focus({ preventScroll: true });
    const end = input.value.length;
    try {
      input.setSelectionRange(end, end);
    } catch {
      // Ignore if input type doesn't support selection ranges
    }
  }, [open]);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const viewportWidth = window.innerWidth || 1024;
    const viewportHeight = window.innerHeight || 768;
    const width = Math.min(
      Math.max(rect.width, MIN_POPOVER_WIDTH),
      Math.max(120, viewportWidth - MARGIN * 2),
    );
    const preferredLeft = align === "right" ? rect.right - width : rect.left;
    const left = Math.max(MARGIN, Math.min(preferredLeft, viewportWidth - width - MARGIN));

    const popoverHeight = contentRef.current?.offsetHeight || DEFAULT_POPOVER_HEIGHT;
    const spaceBelow = Math.max(0, viewportHeight - rect.bottom - MARGIN);
    const spaceAbove = Math.max(0, rect.top - MARGIN);
    const openAbove = popoverHeight + GAP > spaceBelow && spaceAbove > spaceBelow;

    if (openAbove) {
      setPopoverStyle({
        position: "fixed",
        left,
        bottom: Math.max(MARGIN, viewportHeight - rect.top + GAP),
        width,
        maxHeight: Math.max(120, Math.floor(spaceAbove - GAP)),
      });
    } else {
      setPopoverStyle({
        position: "fixed",
        left,
        top: Math.max(MARGIN, rect.bottom + GAP),
        width,
        maxHeight: Math.max(120, Math.floor(spaceBelow - GAP)),
      });
    }
  }, [align, contentRef, triggerRef]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && contentRef.current?.contains(event.target)) return;
      updatePosition();
    };
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open, updatePosition, contentRef]);

  // Keep the highlighted option scrolled into view during arrow-key navigation
  useEffect(() => {
    if (!open || activeIndex < 0) return;
    const el = document.getElementById(`${listId}-opt-${activeIndex}`);
    el?.scrollIntoView?.({ block: "nearest" });
  }, [open, activeIndex, listId]);

  const closeToTrigger = useCallback(() => {
    clearTrackedEditableField();
    openRef.current = false;
    setOpen(false);
    setTyped("");
    triggerRef.current?.focus();
  }, [setOpen, triggerRef]);

  const pick = useCallback(
    (option: ActionPickerOption) => {
      if (option.disabled) return;
      clearTrackedEditableField();
      openRef.current = false;
      setOpen(false);
      setTyped("");
      triggerRef.current?.focus();
      onSelect(option.value);
    },
    [onSelect, setOpen, triggerRef],
  );

  const openFresh = useCallback(
    (direction: "down" | "up" = "down") => {
      openDirectionRef.current = direction;
      openRef.current = true;
      setTyped("");
      setOpen(true);
    },
    [setOpen],
  );

  const triggerClassName =
    variant === "quiet"
      ? `${QUIET_FIELD} group/select inline-flex w-full min-w-0 items-center justify-between gap-1.5 text-left pointer-coarse:py-2 ${
          isEmpty ? "text-ink-muted" : "text-ink-primary"
        } ${className}`
      : `${VARIANT_CLASSES[variant]} ${className}`;

  const activeOption = activeIndex >= 0 ? matches[activeIndex] : undefined;

  return (
    <div
      ref={rootRef}
      className={variant === "quiet" ? "relative block min-w-0" : "relative inline-flex"}
    >
      <button
        ref={triggerRef}
        id={id}
        type="button"
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={id ? undefined : label}
        onClick={(e) => {
          e.stopPropagation();
          if (open) {
            closeToTrigger();
          } else {
            openFresh("down");
          }
        }}
        onKeyDown={(e) => {
          if (disabled || e.metaKey || e.ctrlKey || e.altKey) return;
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            e.stopPropagation();
            openFresh(e.key === "ArrowUp" ? "up" : "down");
            return;
          }
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            e.stopPropagation();
            if (open) closeToTrigger();
            else openFresh("down");
            return;
          }
          if (e.key.length === 1) {
            e.preventDefault();
            e.stopPropagation();
            setTyped((prev) => (openRef.current ? prev + e.key : e.key));
            openDirectionRef.current = "down";
            openRef.current = true;
            setOpen(true);
          }
        }}
        className={triggerClassName}
      >
        <span className="b4-bidi min-w-0 truncate">{buttonText}</span>
        <ChevronDown
          aria-hidden="true"
          className={
            variant === "quiet"
              ? "h-3.5 w-3.5 shrink-0 text-ink-muted opacity-0 group-aria-expanded/select:opacity-100 group-focus-visible/select:opacity-100 group-hover/select:opacity-100 pointer-coarse:opacity-100"
              : "h-3 w-3 shrink-0 text-ink-muted"
          }
        />
      </button>

      {open &&
        createPortal(
          // biome-ignore lint/a11y/useKeyWithClickEvents: stop synthetic portal clicks from bubbling to parent rows
          <dialog
            ref={contentRef}
            open
            aria-label={label}
            style={popoverStyle}
            onClick={(e) => e.stopPropagation()}
            className="z-50 m-0 flex flex-col overflow-hidden rounded-lg border border-border-strong bg-surface-elevated p-1 text-xs text-ink-primary shadow-[0_12px_32px_-8px_rgba(0,0,0,0.5)]"
          >
            <input
              ref={inputRef}
              dir="auto"
              role="combobox"
              aria-label={searchPlaceholder}
              aria-expanded="true"
              aria-controls={listId}
              aria-autocomplete="list"
              aria-activedescendant={activeOption ? `${listId}-opt-${activeIndex}` : undefined}
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              placeholder={searchPlaceholder}
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Tab") {
                  e.preventDefault();
                  e.stopPropagation();
                  closeToTrigger();
                  return;
                }
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  e.stopPropagation();
                  setActiveIndex((cur) =>
                    cur < 0 ? firstEnabledIndex(matches, false) : stepEnabledIndex(matches, cur, 1),
                  );
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  e.stopPropagation();
                  setActiveIndex((cur) =>
                    cur < 0 ? firstEnabledIndex(matches, true) : stepEnabledIndex(matches, cur, -1),
                  );
                  return;
                }
                if (e.key === "Enter") {
                  if (e.nativeEvent.isComposing) return;
                  e.preventDefault();
                  e.stopPropagation();
                  if (activeOption && !activeOption.disabled) pick(activeOption);
                }
              }}
              className={FIELD}
            />
            <div
              id={listId}
              role="listbox"
              aria-label={label}
              tabIndex={-1}
              onMouseDown={(e) => e.preventDefault()}
              className="mt-1 min-h-0 flex-1 overflow-y-auto outline-none"
            >
              {matches.length === 0 ? (
                <p className="px-2 py-2 text-center text-xs text-ink-muted">No matches</p>
              ) : (
                matches.map((option, i) => {
                  const isActive = i === activeIndex;
                  const isChosen = value !== undefined && option.value === value;
                  return (
                    // biome-ignore lint/a11y/useKeyWithClickEvents: Enter in the filter input chooses the active option
                    <div
                      key={option.value}
                      id={`${listId}-opt-${i}`}
                      role="option"
                      tabIndex={-1}
                      aria-selected={isActive}
                      aria-disabled={option.disabled || undefined}
                      onMouseMove={() => {
                        if (!option.disabled && activeIndex !== i) setActiveIndex(i);
                      }}
                      onClick={() => pick(option)}
                      className={`flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors ${
                        isActive
                          ? "bg-surface-hover text-ink-primary forced-colors:bg-[Highlight] forced-colors:text-[HighlightText] forced-colors:[&_span]:text-[HighlightText] forced-colors:[&_svg]:text-[HighlightText]"
                          : "text-ink-primary"
                      } ${option.disabled ? "cursor-not-allowed opacity-40" : ""}`}
                    >
                      {option.color && (
                        <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center">
                          <span
                            className="h-2 w-2 rounded-full"
                            style={{ backgroundColor: sanitizeLabelColor(option.color) }}
                          />
                        </span>
                      )}
                      <span className="b4-bidi min-w-0 flex-1 truncate">{option.label}</span>
                      {option.detail && (
                        <span className="shrink-0 text-[11px] text-ink-muted">{option.detail}</span>
                      )}
                      {isChosen && <Check className="h-3.5 w-3.5 shrink-0 text-accent" />}
                    </div>
                  );
                })
              )}
            </div>
          </dialog>,
          document.body,
        )}
    </div>
  );
}

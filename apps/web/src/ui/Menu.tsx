import { Check, ChevronDown, Ellipsis, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { clearTrackedEditableField } from "../lib/shortcutState.ts";
import { SECONDARY_BUTTON, TOOL_BUTTON } from "./buttonStyles.ts";
import { useMenu } from "./useMenu.ts";

export interface MenuEntry {
  label: string;
  icon?: LucideIcon;
  /** A dot in this color, in place of an icon. */
  color?: string;
  /** For one of several choices: whether it is the current one. */
  checked?: boolean;
  disabled?: boolean;
  danger?: boolean;
  /** Keeps the popover open, e.g. when switching it to an inline panel like Pick a day. */
  keepOpen?: boolean;
  onSelect: () => void;
}

export interface MenuGroup {
  heading?: string;
  entries: readonly MenuEntry[];
}

/** A "⋯" button with a menu of named actions. A line separates the groups. */
export function Menu(props: {
  label: string;
  /** Shows the label on the button, next to this icon. */
  icon?: LucideIcon;
  /** For a menu that is a choice: shows the current one on the button. */
  value?: string;
  /** For a toolbar: without a frame, and the menu opens to the right. */
  tool?: boolean;
  /** Makes room for longer entries. */
  wide?: boolean;
  disabled?: boolean;
  groups: readonly MenuGroup[];
  /** Replaces the menu with an inline dialog panel while open. */
  panel?: {
    label: string;
    render: (close: () => void) => ReactNode;
  };
  /** Runs synchronously before Escape, an outside click, or the trigger closes the menu. */
  onClose?: () => void;
}) {
  const { open, setOpen, rootRef, triggerRef, menuRef } = useMenu({
    paused: Boolean(props.panel),
    onClose: () => {
      clearTrackedEditableField(rootRef.current);
      props.onClose?.();
    },
  });
  const groups = props.groups.filter((group) => group.entries.length > 0);
  const text = props.value ?? (props.icon && props.label);

  function closeAndFocusTrigger() {
    clearTrackedEditableField(rootRef.current);
    setOpen(false);
    triggerRef.current?.focus();
  }

  return (
    <div ref={rootRef} className="relative flex">
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={props.value ? `${props.label}: ${props.value}` : text ? undefined : props.label}
        title={text === props.label ? undefined : props.label}
        disabled={props.disabled}
        onMouseDown={(e) => {
          if (open && props.panel) e.preventDefault();
        }}
        onClick={() => {
          if (open) {
            props.onClose?.();
            closeAndFocusTrigger();
          } else {
            setOpen(true);
          }
        }}
        className={
          props.tool
            ? TOOL_BUTTON
            : text
              ? SECONDARY_BUTTON
              : "rounded-md p-1.5 text-ink-secondary transition-colors hover:bg-surface-hover hover:text-ink-primary focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
        }
      >
        {text ? (
          <>
            {props.icon && <props.icon className="h-3.5 w-3.5" />}
            <span className="b4-bidi">{text}</span>
            <ChevronDown className="h-3 w-3 text-ink-muted" />
          </>
        ) : (
          <Ellipsis className="h-4 w-4" />
        )}
      </button>
      {open &&
        (props.panel ? (
          <div
            ref={menuRef}
            role="dialog"
            aria-label={props.panel.label}
            className={`absolute top-full z-40 mt-1 max-h-[70dvh] ${props.wide ? "w-72" : "w-52"} overflow-y-auto rounded-[10px] border border-border-strong bg-surface-elevated text-xs shadow-[0_12px_32px_-8px_rgba(0,0,0,0.5)] data-above:top-auto data-above:bottom-full data-above:mt-0 data-above:mb-1 ${
              props.tool ? "left-0 data-flipped:right-0 data-flipped:left-auto" : "right-0"
            }`}
          >
            {props.panel.render(closeAndFocusTrigger)}
          </div>
        ) : (
          <div
            ref={menuRef}
            role="menu"
            aria-label={props.label}
            className={`absolute top-full z-40 mt-1 max-h-[70dvh] ${props.wide ? "w-72" : "w-52"} divide-y divide-border-subtle overflow-y-auto rounded-[10px] border border-border-strong bg-surface-elevated text-xs shadow-[0_12px_32px_-8px_rgba(0,0,0,0.5)] data-above:top-auto data-above:bottom-full data-above:mt-0 data-above:mb-1 ${
              props.tool ? "left-0 data-flipped:right-0 data-flipped:left-auto" : "right-0"
            }`}
          >
            {groups.map((group, groupIdx) => (
              <fieldset
                // biome-ignore lint/suspicious/noArrayIndexKey: static menu groups have no ids and never reorder
                key={`${group.heading ?? "group"}-${groupIdx}`}
                aria-label={group.heading}
                className="p-1"
              >
                {group.heading && (
                  <div aria-hidden="true" className="px-2 pt-1 pb-0.5 text-[11px] text-ink-muted">
                    {group.heading}
                  </div>
                )}
                {group.entries.map((entry, entryIdx) => {
                  const entryKey = `${entry.label}-${entryIdx}`;
                  const onSelect = () => {
                    if (entry.keepOpen) {
                      entry.onSelect();
                      return;
                    }
                    setOpen(false);
                    // An entry that moves the keyboard elsewhere does so after this
                    triggerRef.current?.focus();
                    entry.onSelect();
                  };
                  const className = `flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors -outline-offset-2 hover:bg-surface-hover disabled:opacity-40 ${
                    entry.danger ? "text-danger" : "text-ink-primary"
                  }`;
                  const body = (
                    <>
                      {entry.icon && <entry.icon className="h-3.5 w-3.5 shrink-0" />}
                      {entry.color && (
                        <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center">
                          <span
                            className="h-2 w-2 rounded-full"
                            style={{ backgroundColor: entry.color }}
                          />
                        </span>
                      )}
                      <span className="b4-bidi min-w-0 flex-1 truncate">{entry.label}</span>
                      {entry.checked && <Check className="h-3.5 w-3.5 shrink-0" />}
                    </>
                  );
                  return entry.checked === undefined ? (
                    <button
                      key={entryKey}
                      type="button"
                      role="menuitem"
                      disabled={entry.disabled}
                      onClick={onSelect}
                      className={className}
                    >
                      {body}
                    </button>
                  ) : (
                    <button
                      key={entryKey}
                      type="button"
                      role="menuitemradio"
                      aria-checked={entry.checked}
                      disabled={entry.disabled}
                      onClick={onSelect}
                      className={className}
                    >
                      {body}
                    </button>
                  );
                })}
              </fieldset>
            ))}
          </div>
        ))}
    </div>
  );
}

import type { Item } from "@b4work/contracts";
import type { DraggableSyntheticListeners } from "@dnd-kit/core";
import type { ReactNode } from "react";
import type { ItemSelection } from "../lib/useItemSelection.ts";
import { useNearScreen } from "../lib/useNearScreen.ts";
import { Bidi } from "./BidiText.tsx";
import { CompleteButton } from "./CompleteButton.tsx";
import { SelectBox } from "./SelectBox.tsx";

/** For a control inside the badges, so that a click does not open the item. */
export const ROW_CONTROL = "relative z-10 has-aria-expanded:z-40";

/**
 * An item in a list. A click anywhere opens it, except on its controls. What does not fit next to the
 * title goes below it.
 */
export function ItemRow(props: {
  item: Item;
  /** Optional formatted title to display (e.g. multi-day "(day 2 of 5)") while keeping `item.title` for actions. */
  displayTitle?: string;
  /** Its place in a list that is long. */
  rowIndex?: number;
  canceled?: boolean;
  /** The keyboard is at this row. Leave it out where the keyboard can't go through the list. */
  focused?: boolean;
  /** For a list where several items can be picked. */
  selection?: Pick<ItemSelection, "isSelected" | "isSelecting" | "toggleItem">;
  onToggleDone: () => void;
  onOpen: () => void;
  /** For a list that can be put in another order. The controls in the row don't drag it. */
  dragListeners?: DraggableSyntheticListeners;
  badges: ReactNode;
  /** More about the item, below its title. */
  details?: ReactNode;
  /** Quiet prefix before the title, such as "Ask again:" for a scheduled follow-up. */
  titlePrefix?: string;
  /** Controls at the end of the row. */
  children?: ReactNode;
  /** Shows once the pointer or the keyboard gets to the row. Touch screens open the item instead. */
  menu?: ReactNode;
}) {
  const { item, selection } = props;
  const isSelected = selection?.isSelected(item.id) ?? false;
  const isClosed = Boolean(item.completedAt) || props.canceled;
  const { ref, isNear, style } = useNearScreen(props.rowIndex);
  // Far from the screen, this is the room of what is before the title, so that the title stays there
  const start = isNear ? "pl-3" : selection ? "pl-16.5 pointer-coarse:pl-10" : "pl-10";
  return (
    <div
      ref={ref}
      style={style}
      data-row-id={item.id}
      data-kb-item-id={props.focused === undefined ? undefined : item.id}
      data-kb-focused={props.focused ? "true" : undefined}
      className={`group relative flex flex-wrap items-start gap-x-2.5 gap-y-1 py-1.5 pr-2 pointer-coarse:py-2 ${start} ${
        props.focused
          ? "bg-accent/10 ring-1 ring-accent/70 ring-inset forced-colors:outline-2 forced-colors:-outline-offset-2 forced-colors:outline-[Highlight]"
          : isSelected
            ? "bg-accent/10 forced-colors:border-l-4 forced-colors:border-l-[Highlight]"
            : "hover:bg-surface-hover/40"
      }`}
    >
      {/* Everything in the first line is as high as this, so that a longer title moves nothing */}
      {isNear && (
        <div className="flex h-7.5 items-center gap-2.5">
          {selection && (
            <SelectBox
              title={item.title}
              checked={isSelected}
              selecting={selection.isSelecting}
              onToggle={(shiftKey) => selection.toggleItem(item.id, shiftKey)}
            />
          )}
          <CompleteButton
            title={item.title}
            done={Boolean(item.completedAt)}
            canceled={props.canceled}
            onToggle={props.onToggleDone}
          />
        </div>
      )}
      <div className="flex min-w-0 flex-1 basis-56 flex-wrap items-start gap-x-3">
        <button
          type="button"
          data-kb-item-trigger={props.focused === undefined ? undefined : ""}
          data-kb-row-title
          data-row-action="open"
          data-item-trigger={item.id}
          aria-label={
            item.parentTitle
              ? `${props.titlePrefix ? `${props.titlePrefix} ` : ""}${props.displayTitle ?? item.title}, part of ${item.parentTitle}`
              : undefined
          }
          onClick={(e) => {
            if (selection?.isSelecting) selection.toggleItem(item.id, e.shiftKey);
            else props.onOpen();
          }}
          onKeyDown={(e) => {
            if (
              selection?.isSelecting &&
              e.key === "Enter" &&
              !e.altKey &&
              !e.metaKey &&
              !e.ctrlKey &&
              !e.shiftKey
            ) {
              e.preventDefault();
              props.onOpen();
            }
          }}
          {...props.dragListeners}
          className={`touch-manipulation max-w-full min-w-[min(100%,9rem)] flex-auto py-[0.3125rem] text-left text-sm focus-visible:outline-hidden after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-accent focus-visible:after:ring-inset ${
            isClosed ? "text-ink-muted line-through" : "text-ink-primary"
          }`}
        >
          {props.titlePrefix ? (
            <span className="line-clamp-3 break-words">
              <span className="text-ink-secondary">{props.titlePrefix} </span>
              <Bidi className="b4-bidi">{props.displayTitle ?? item.title}</Bidi>
            </span>
          ) : (
            <span className="b4-bidi line-clamp-3 break-words">
              {props.displayTitle ?? item.title}
            </span>
          )}
        </button>
        {isNear && (
          <div className="flex min-h-7.5 max-w-full flex-wrap items-center gap-1.5 py-1 empty:hidden">
            {props.badges}
          </div>
        )}
        {isNear && props.details && (
          <div className="basis-full space-y-0.5 pb-1 text-xs text-ink-secondary">
            {props.details}
          </div>
        )}
      </div>
      {isNear && (props.children || selection?.isSelecting) && (
        <div
          className={`${ROW_CONTROL} ml-auto flex min-h-7.5 flex-wrap items-center justify-end gap-1.5`}
        >
          {selection?.isSelecting && (
            <button
              type="button"
              aria-label={`Open "${item.title}"`}
              onClick={props.onOpen}
              className="rounded px-1.5 py-0.5 text-2xs font-medium text-ink-secondary hover:bg-surface-hover hover:text-ink-primary focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
            >
              Open
            </button>
          )}
          {props.children}
        </div>
      )}
      {isNear && props.menu && (
        <div
          className={`${ROW_CONTROL} flex h-7.5 items-center opacity-0 group-hover:opacity-100 focus-within:opacity-100 has-aria-expanded:opacity-100 pointer-coarse:hidden`}
        >
          {props.menu}
        </div>
      )}
    </div>
  );
}

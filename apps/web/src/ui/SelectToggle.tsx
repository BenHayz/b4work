import type { ItemSelection } from "../lib/useItemSelection.ts";
import { SECONDARY_BUTTON } from "./buttonStyles.ts";

/** Shows the select boxes, for screens without a pointer that could hover over an item. */
export function SelectToggle(props: { selection: ItemSelection }) {
  return (
    <button
      type="button"
      aria-pressed={props.selection.isSelecting}
      title="Select several items (Space)"
      onClick={props.selection.toggleSelecting}
      className={`${SECONDARY_BUTTON} aria-pressed:border-accent forced-colors:aria-pressed:border-[Highlight] forced-colors:aria-pressed:bg-[Highlight] forced-colors:aria-pressed:text-[HighlightText]`}
    >
      Select
    </button>
  );
}

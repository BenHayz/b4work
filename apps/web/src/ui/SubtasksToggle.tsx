import type { SubtaskCount } from "@b4work/contracts";
import { ListChecks } from "lucide-react";
import { ROW_CONTROL } from "./ItemRow.tsx";

/** "2/5": how many subtasks are done. A click shows them below the item, or hides them again. */
export function SubtasksToggle(props: {
  title: string;
  /** Nothing shows for an item without subtasks. */
  count: SubtaskCount | undefined;
  open: boolean;
  onToggle: () => void;
}) {
  const { count, open } = props;
  if (!count?.total) return null;
  return (
    <button
      type="button"
      aria-expanded={open}
      aria-label={`${open ? "Collapse" : "Expand"} subtasks for "${props.title}" (${count.completed} of ${count.total} complete)`}
      onClick={props.onToggle}
      className={`${ROW_CONTROL} inline-flex shrink-0 items-center gap-1 rounded bg-ink-secondary/10 px-1.5 py-0.5 text-[11px] leading-4 text-ink-secondary focus-visible:outline-hidden hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent aria-expanded:bg-accent/15 aria-expanded:text-ink-primary forced-colors:border forced-colors:border-[ButtonBorder] forced-colors:aria-expanded:border-[Highlight] forced-colors:aria-expanded:bg-[Highlight] forced-colors:aria-expanded:text-[HighlightText]`}
    >
      <ListChecks className="h-3 w-3" />
      {count.completed}/{count.total}
    </button>
  );
}

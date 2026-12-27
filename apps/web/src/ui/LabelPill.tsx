import type { Label } from "@b4work/contracts";
import { sanitizeLabelColor } from "@b4work/contracts/labels";
import { X } from "lucide-react";

export function LabelPill(props: {
  label: Pick<Label, "name" | "color">;
  compact?: boolean;
  /** Adds a button for it. */
  onRemove?: () => void;
}) {
  const { name, color } = props.label;
  const hex = sanitizeLabelColor(color);
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1 rounded-full border font-medium text-ink-primary ${
        props.compact ? "px-1.5 py-0.5 text-[10px]" : "px-2 py-0.5 text-[11px]"
      }`}
      style={{
        backgroundColor: `${hex}1a`,
        borderColor: `${hex}55`,
      }}
    >
      <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ backgroundColor: hex }} />
      <span className="b4-bidi max-w-28 truncate">{name}</span>
      {props.onRemove && (
        <button
          type="button"
          aria-label={`Remove the label "${name}"`}
          title="Remove"
          onClick={props.onRemove}
          className="-my-0.5 -mr-1.5 rounded-full p-1 text-ink-secondary focus-visible:outline-hidden hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent pointer-coarse:p-2"
        >
          <X className="h-3 w-3" />
        </button>
      )}
    </span>
  );
}

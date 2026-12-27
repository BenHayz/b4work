import type { Label } from "@b4work/contracts";
import {
  LABEL_COLOR_PALETTE,
  normalizeLabelName,
  sanitizeLabelColor,
} from "@b4work/contracts/labels";

/** The color that the fewest labels have, so that a new one stands out. */
export function pickLabelColor(labels: readonly Label[]): string {
  const uses = (color: string) =>
    labels.filter((label) => sanitizeLabelColor(label.color) === color).length;
  return LABEL_COLOR_PALETTE.reduce<string>(
    (best, color) => (uses(color) < uses(best) ? color : best),
    LABEL_COLOR_PALETTE[0],
  );
}

/** True when `label` is for all Spaces and a Space label in `labels` shares its name. */
export function isDuplicateGlobalLabel(label: Label, labels: readonly Label[]): boolean {
  if (label.spaceId !== null) return false;
  const norm = normalizeLabelName(label.name);
  return labels.some((other) => other.spaceId !== null && normalizeLabelName(other.name) === norm);
}

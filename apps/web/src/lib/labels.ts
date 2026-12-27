import type { Label } from "@b4work/contracts";
import { LABEL_COLOR_PALETTE, sanitizeLabelColor } from "@b4work/contracts/labels";

/** The color that the fewest labels have, so that a new one stands out. */
export function pickLabelColor(labels: readonly Label[]): string {
  const uses = (color: string) =>
    labels.filter((label) => sanitizeLabelColor(label.color) === color).length;
  return LABEL_COLOR_PALETTE.reduce<string>(
    (best, color) => (uses(color) < uses(best) ? color : best),
    LABEL_COLOR_PALETTE[0],
  );
}

import { COLORS } from "@b4work/contracts/labels";
import { useId, useState } from "react";

/** Dots to pick a color from. */
export function ColorChoice(props: { value: string; onChange: (color: string) => void }) {
  const name = useId();
  // An agent or an import can have picked any color, and it stays there to go back to
  const [first] = useState(props.value.toLowerCase());
  const colors = COLORS.some(({ value }) => value === first)
    ? COLORS
    : [{ value: first, name: "Current color" }, ...COLORS];
  return (
    <fieldset className="space-y-1 text-xs">
      <legend>Color</legend>
      <div className="flex flex-wrap gap-1.5">
        {colors.map((color) => (
          <input
            key={color.value}
            type="radio"
            name={name}
            aria-label={color.name}
            title={color.name}
            checked={props.value.toLowerCase() === color.value}
            onChange={() => props.onChange(color.value)}
            style={{ backgroundColor: color.value }}
            className="size-5 cursor-pointer appearance-none rounded-full border-2 border-surface-elevated focus-visible:outline-hidden checked:ring-2 checked:ring-ink-primary focus-visible:ring-2 focus-visible:ring-accent forced-colors:forced-color-adjust-none forced-colors:border-[ButtonBorder] forced-colors:checked:border-[Highlight] pointer-coarse:size-7"
          />
        ))}
      </div>
    </fieldset>
  );
}

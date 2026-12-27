import type { ComponentProps } from "react";

/**
 * A text box as tall as its text, so nothing is cut off or scrolls inside it.
 *
 * `className` styles the frame, which the text takes its font from. Padding goes on the text and
 * its hidden copy: `*:p-2 after:p-2`.
 */
export function AutoGrowTextarea({
  className = "",
  dir = "auto",
  ...textarea
}: ComponentProps<"textarea"> & { value: string }) {
  return (
    <div className={`b4-autogrow ${className}`} data-value={textarea.value}>
      <textarea rows={1} dir={dir} {...textarea} />
    </div>
  );
}

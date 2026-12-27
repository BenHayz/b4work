import type { ReactNode } from "react";
import { createPortal } from "react-dom";

/** The controls of a view itself. The page of a Space has a place for them next to its filters. */
export function ViewOptions(props: { slot?: HTMLElement | null; children: ReactNode }) {
  if (props.slot === undefined) {
    return <div className="flex flex-wrap justify-end gap-2">{props.children}</div>;
  }
  return props.slot && createPortal(props.children, props.slot);
}

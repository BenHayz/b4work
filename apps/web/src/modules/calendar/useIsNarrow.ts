import { useLayoutEffect, useState } from "react";
import { readRootFontScale, subscribeRootFontScale } from "../../lib/rootFontScale.ts";

/** Below this, seven columns next to each other have no room for a title. In rem (544px at 16px). */
const NARROW_REM = 34;

/** Without it, a scrollbar that only one of the two layouts needs could switch them back and forth. */
const SLACK = 20;

/** Whether an element is too narrow for a table with seven days. */
export function useIsNarrow(): [ref: (element: HTMLElement | null) => void, isNarrow: boolean] {
  const [element, setElement] = useState<HTMLElement | null>(null);
  const [isNarrow, setIsNarrow] = useState(false);
  useLayoutEffect(() => {
    if (!element) return;
    const measure = () => {
      const width = element.clientWidth;
      // An element that nobody sees has no width
      if (width > 0) {
        const threshold = NARROW_REM * 16 * readRootFontScale();
        setIsNarrow((before) => width < threshold + (before ? SLACK : 0));
      }
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    const stopFontScale = subscribeRootFontScale(measure);
    return () => {
      observer.disconnect();
      stopFontScale();
    };
  }, [element]);
  return [setElement, isNarrow];
}

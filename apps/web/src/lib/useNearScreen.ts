import type { Item } from "@b4work/contracts";
import { useCallback, useState } from "react";

/** Up to this many rows, a list is quick anyway. */
const SHORT_LIST = 100;

/** What a list shows before anyone scrolls, even on a tall screen. */
const FIRST_ROWS = 40;

/** About one more screen above and below, so that a row is ready before it comes into sight. */
const MARGIN = "800px 0px";

type OnChange = (isNear: boolean, height: number) => void;

const watched = new WeakMap<Element, OnChange>();
let observer: IntersectionObserver | undefined;

function watch(element: Element, onChange: OnChange): () => void {
  observer ??= new IntersectionObserver(
    (entries) => {
      for (const { target, isIntersecting, boundingClientRect } of entries) {
        // Someone may be writing in it, or have its menu open
        if (!isIntersecting && target.contains(document.activeElement)) continue;
        watched.get(target)?.(isIntersecting, boundingClientRect.height);
      }
    },
    // The second one is for lists that scroll inside the page. TypeScript doesn't know it yet, and a
    // browser that doesn't either fills in the rows as they come into sight.
    { rootMargin: MARGIN, scrollMargin: MARGIN } as IntersectionObserverInit,
  );
  watched.set(element, onChange);
  observer.observe(element);
  return () => {
    observer?.unobserve(element);
    watched.delete(element);
  };
}

/**
 * The place of every row in a long list, by the ID of its item. A board has several columns. When
 * everything on the page is short, no row has a place.
 */
export function placesInLongList(
  ...columns: ReadonlyArray<readonly Item[]>
): ReadonlyMap<string, number> {
  const count = columns.reduce((sum, items) => sum + items.length, 0);
  if (count <= SHORT_LIST) return new Map();
  return new Map(
    columns.flatMap((items) => items.map((item, index): [string, number] => [item.id, index])),
  );
}

/**
 * Keeps a long list quick: a row that is far from the screen only needs to show its title. That is
 * enough to find it on the page, to get to it with the keyboard, and to hear it read out.
 *
 * `rowIndex` comes from `placesInLongList`. Without one, the row always shows everything.
 */
export function useNearScreen(rowIndex: number | undefined) {
  const isLong = rowIndex !== undefined;
  const isFirst = !isLong || rowIndex < FIRST_ROWS;
  const [row, setRow] = useState({ isNear: isFirst, height: 0, isFirst });
  if (row.isFirst !== isFirst) {
    // It comes to the top while someone types in a filter, for example. The observer only tells
    // later, and until then the row would be seen without the rest.
    setRow({ ...row, isNear: row.isNear || isFirst, isFirst });
  }
  const ref = useCallback(
    (element: Element | null) => {
      if (!element || !isLong) return;
      return watch(element, (isNear, height) =>
        setRow((before) => (before.isNear === isNear ? before : { ...before, isNear, height })),
      );
    },
    [isLong],
  );
  return {
    ref,
    isNear: row.isNear,
    /** Keeps the place of a row that was near before, so that the page doesn't move. */
    style: !row.isNear && row.height > 0 ? { height: row.height } : undefined,
  };
}

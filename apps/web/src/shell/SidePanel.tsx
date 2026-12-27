import {
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";
import { useStoredState } from "../lib/useStoredState.ts";

/** In pixels. With less, the fields of an item have no room for their values. */
const LEAST = 320;

/** What an item has until someone drags its edge, which is `w-96`. */
const USUAL = 384;

/** Width of the open desktop sidebar (`w-64`). */
const SIDEBAR_WIDTH = 256;

/** Minimum room beside the sidebar to show the page and an item side by side. */
const MIN_SPLIT_ROOM = USUAL * 2;

/** The page keeps as much as an item usually has. With less, the rows of a list fall apart. */
export const mostPanelWidth = (room: number): number => Math.max(USUAL, room - USUAL);

/** Overlay the open item whenever splitting would leave the page narrower than `USUAL`. */
export const shouldOverlayPanel = (room: number): boolean => room < MIN_SPLIT_ROOM;

/** What the arrow keys add to the width. */
const STEPS: Record<string, number> = { ArrowLeft: 32, ArrowRight: -32 };

const readWidth = (stored: unknown): number | null =>
  typeof stored === "number" && stored >= LEAST ? stored : null;

function measureRoom(parent: HTMLElement | null, hasSidebar: boolean): number {
  const clientWidth = parent?.clientWidth ?? 0;
  if (clientWidth > 0) return clientWidth;
  return Math.max(0, window.innerWidth - (hasSidebar ? SIDEBAR_WIDTH : 0));
}

/**
 * Holds the open item beside the page. Its left edge can be dragged, and the browser remembers how
 * wide someone likes it. Whenever splitting would leave the page too narrow (including half-screen
 * windows with the sidebar open), the item covers the page and there is no edge to drag.
 */
export function SidePanel({
  hasSidebar = false,
  children,
}: {
  hasSidebar?: boolean;
  children: ReactNode | ((isOverlay: boolean) => ReactNode);
}) {
  /** `null` is the usual one. */
  const [width, setWidth] = useStoredState("b4work-item-width", readWidth);
  const ref = useRef<HTMLDivElement>(null);
  const dragStart = useRef({ x: 0, width: 0 });
  const [room, setRoom] = useState(() => measureRoom(null, hasSidebar));

  useEffect(() => {
    const parent = ref.current?.parentElement ?? null;
    const update = () => setRoom(measureRoom(parent, hasSidebar));
    update();
    window.addEventListener("resize", update);
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    if (parent && observer) observer.observe(parent);
    return () => {
      window.removeEventListener("resize", update);
      observer?.disconnect();
    };
  }, [hasSidebar]);

  const isOverlay = shouldOverlayPanel(room);
  const most = mostPanelWidth(room);
  const current = Math.max(LEAST, Math.min(width ?? USUAL, most));

  const shownWidth = () => {
    const measured = ref.current?.offsetWidth ?? 0;
    return measured > 0 ? measured : current;
  };
  const resize = (next: number) => {
    const latestRoom = measureRoom(ref.current?.parentElement ?? null, hasSidebar);
    setWidth(Math.round(Math.max(LEAST, Math.min(next, mostPanelWidth(latestRoom)))));
  };

  function onPointerDown(event: PointerEvent<HTMLElement>) {
    if (event.button !== 0) return;
    event.preventDefault(); // The keyboard stays where it is, such as in the notes
    event.currentTarget.setPointerCapture(event.pointerId);
    dragStart.current = { x: event.clientX, width: shownWidth() };
  }

  function onPointerMove(event: PointerEvent<HTMLElement>) {
    const edge = event.currentTarget;
    if (!edge.hasPointerCapture(event.pointerId)) return;
    // Without a button, someone let go where the browser didn't notice
    if (event.buttons === 0) edge.releasePointerCapture(event.pointerId);
    else resize(dragStart.current.width + dragStart.current.x - event.clientX);
  }

  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === "Enter" || event.key === "Home") {
      event.preventDefault();
      setWidth(null);
      return;
    }
    const by = STEPS[event.key];
    if (!by) return;
    event.preventDefault();
    resize(shownWidth() + by);
  }

  const content = typeof children === "function" ? children(isOverlay) : children;
  return (
    <div
      ref={ref}
      style={isOverlay ? undefined : { width: width ?? undefined }}
      // The same as `mostPanelWidth`, for when the window gets smaller
      className={
        isOverlay ? "contents" : "relative flex w-96 max-w-[max(24rem,100%-24rem)] shrink-0"
      }
    >
      {content}
      {!isOverlay && (
        // biome-ignore lint/a11y/useSemanticElements: focusable resize splitter (ARIA window splitter pattern), not a thematic <hr>
        <div
          role="separator"
          aria-label="Width of the item"
          aria-orientation="vertical"
          aria-valuemin={LEAST}
          aria-valuemax={most}
          aria-valuenow={current}
          title="Drag to change the width, double-click or press Enter to reset it"
          tabIndex={0}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onDoubleClick={() => setWidth(null)}
          onKeyDown={onKeyDown}
          className="absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize touch-none focus-visible:outline-hidden select-none after:absolute after:inset-y-0 after:left-[3px] after:w-0.5 after:transition-colors hover:after:bg-accent focus-visible:after:bg-accent active:after:bg-accent"
        />
      )}
    </div>
  );
}

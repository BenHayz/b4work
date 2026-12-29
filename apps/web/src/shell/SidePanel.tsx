import {
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { readRootFontScale, useRootFontScale } from "../lib/rootFontScale.ts";
import { useStoredState } from "../lib/useStoredState.ts";

const BASE_FONT_PX = 16;

/** In rem (`20rem` = 320px at 100%). With less, the fields of an item have no room for their values. */
const LEAST_REM = 20;

/** What an item has until someone drags its edge, which is `w-96` (`24rem` = 384px at 100%). */
const USUAL_REM = 24;

/** Width of the open desktop sidebar (`w-64` = `16rem` = 256px at 100%). */
const SIDEBAR_REM = 16;

/** Minimum room beside the sidebar to show the page and an item side by side (`48rem` = 768px at 100%). */
const MIN_SPLIT_REM = USUAL_REM * 2;

const remToPx = (rem: number, fontScale: number): number =>
  Math.round(rem * BASE_FONT_PX * fontScale);

/** The page keeps as much as an item usually has. With less, the rows of a list fall apart. */
export const mostPanelWidth = (room: number, fontScale = readRootFontScale()): number => {
  const usual = remToPx(USUAL_REM, fontScale);
  return Math.max(usual, room - usual);
};

/** Overlay the open item whenever splitting would leave the page narrower than `USUAL`. */
export const shouldOverlayPanel = (room: number, fontScale = readRootFontScale()): boolean =>
  room < remToPx(MIN_SPLIT_REM, fontScale);

/** What the arrow keys add to the width, in rem (`2rem` = 32px at 100%). */
const STEPS_REM: Record<string, number> = { ArrowLeft: 2, ArrowRight: -2 };

const REM_VALUE = /^(\d+(?:\.\d+)?)rem$/;

const formatRem = (rem: number): string => `${Number(rem.toFixed(4))}rem`;

const parseWidthRem = (value: string | null): number | null => {
  if (!value) return null;
  const match = REM_VALUE.exec(value);
  if (!match) return null;
  const rem = Number.parseFloat(match[1] ?? "");
  return Number.isFinite(rem) && rem >= LEAST_REM ? rem : null;
};

const readStoredWidth = (stored: unknown): string | null => {
  if (typeof stored === "string") {
    const rem = parseWidthRem(stored.trim());
    return rem !== null ? formatRem(rem) : null;
  }
  // Backward compatibility with legacy pixel widths stored before 200%-zoom scaling.
  if (typeof stored === "number" && Number.isFinite(stored) && stored >= LEAST_REM * BASE_FONT_PX) {
    return formatRem(stored / BASE_FONT_PX);
  }
  return null;
};

function measureRoom(parent: HTMLElement | null, hasSidebar: boolean, fontScale: number): number {
  const clientWidth = parent?.clientWidth ?? 0;
  if (clientWidth > 0) return clientWidth;
  return Math.max(0, window.innerWidth - (hasSidebar ? remToPx(SIDEBAR_REM, fontScale) : 0));
}

/**
 * Holds the open item beside the page. Its left edge can be dragged, and the browser remembers how
 * wide someone likes it. Whenever splitting would leave the page too narrow (including half-screen
 * windows with the sidebar open or 200% browser text scaling), the item covers the page and there
 * is no edge to drag.
 */
export function SidePanel({
  hasSidebar = false,
  onOverlayChange,
  children,
}: {
  hasSidebar?: boolean;
  onOverlayChange?: (isOverlay: boolean) => void;
  children: ReactNode | ((isOverlay: boolean) => ReactNode);
}) {
  const fontScale = useRootFontScale();
  /** `null` is the usual one (`24rem` / `w-96`). */
  const [storedWidth, setStoredWidth] = useStoredState("b4work-item-width", readStoredWidth);
  const ref = useRef<HTMLDivElement>(null);
  const dragStart = useRef({ x: 0, width: 0 });
  const [room, setRoom] = useState(() => measureRoom(null, hasSidebar, fontScale));

  useLayoutEffect(() => {
    const parent = ref.current?.parentElement ?? null;
    setRoom(measureRoom(parent, hasSidebar, fontScale));
    const update = () => setRoom(measureRoom(parent, hasSidebar, readRootFontScale()));
    window.addEventListener("resize", update);
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    if (parent && observer) observer.observe(parent);
    return () => {
      window.removeEventListener("resize", update);
      observer?.disconnect();
    };
  }, [hasSidebar, fontScale]);

  const least = remToPx(LEAST_REM, fontScale);
  const usual = remToPx(USUAL_REM, fontScale);
  const isOverlay = shouldOverlayPanel(room, fontScale);
  const most = mostPanelWidth(room, fontScale);
  const widthRem = parseWidthRem(storedWidth);
  const preferred = widthRem !== null ? remToPx(widthRem, fontScale) : usual;
  const current = Math.max(least, Math.min(preferred, most));

  const onOverlayChangeRef = useRef(onOverlayChange);
  onOverlayChangeRef.current = onOverlayChange;
  useLayoutEffect(() => {
    onOverlayChangeRef.current?.(isOverlay);
  }, [isOverlay]);
  useLayoutEffect(
    () => () => {
      onOverlayChangeRef.current?.(false);
    },
    [],
  );

  const shownWidth = () => {
    const measured = ref.current?.offsetWidth ?? 0;
    return measured > 0 ? measured : current;
  };
  const resize = (nextPx: number) => {
    const scale = readRootFontScale();
    const latestRoom = measureRoom(ref.current?.parentElement ?? null, hasSidebar, scale);
    const clampedPx = Math.round(
      Math.max(remToPx(LEAST_REM, scale), Math.min(nextPx, mostPanelWidth(latestRoom, scale))),
    );
    const nextRem = Math.max(LEAST_REM, clampedPx / (BASE_FONT_PX * scale));
    setStoredWidth(formatRem(nextRem));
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
      setStoredWidth(null);
      return;
    }
    const byRem = STEPS_REM[event.key];
    if (!byRem) return;
    event.preventDefault();
    resize(shownWidth() + remToPx(byRem, readRootFontScale()));
  }

  const content = typeof children === "function" ? children(isOverlay) : children;
  return (
    <div
      ref={ref}
      style={isOverlay ? undefined : { width: storedWidth ?? undefined }}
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
          aria-valuemin={least}
          aria-valuemax={most}
          aria-valuenow={current}
          title="Drag to change the width, double-click or press Enter to reset it"
          tabIndex={0}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onDoubleClick={() => setStoredWidth(null)}
          onKeyDown={onKeyDown}
          className="absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize touch-none focus-visible:outline-hidden select-none after:absolute after:inset-y-0 after:left-[3px] after:w-0.5 after:transition-colors hover:after:bg-accent focus-visible:after:bg-accent active:after:bg-accent forced-colors:after:bg-[Highlight]"
        />
      )}
    </div>
  );
}

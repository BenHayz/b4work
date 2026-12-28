import type { CycleWithProgress } from "@b4work/contracts";
import { countOf } from "@b4work/contracts/words";
import { Check, ChevronRight, Columns3, List, Pencil, Play, RotateCcw, Trash2 } from "lucide-react";
import { useEffect, useId, useRef } from "react";
import { api } from "../../lib/api.ts";
import { useUndoableChange } from "../../lib/useUndoableChange.ts";
import { SECONDARY_BUTTON } from "../../ui/buttonStyles.ts";
import { Menu, type MenuEntry } from "../../ui/Menu.tsx";
import type { SpaceViewProps } from "../types.ts";
import { CycleItems } from "./CycleItems.tsx";
import { CycleBar, CycleWords } from "./CycleProgress.tsx";

/** A cycle, how far it is, and what is in it once it is open. */
export function CycleRow(props: {
  view: SpaceViewProps;
  entry: CycleWithProgress;
  todayKey: string;
  isOpen: boolean;
  /** Brings it into sight, for someone who came here to see it. */
  isWanted: boolean;
  onToggle: () => void;
  onEdit: () => void;
  /** Asks for the days it goes on, because its own are over. */
  onReopen: () => void;
  onFinish: () => void;
}) {
  const { entry, todayKey, isOpen } = props;
  const { cycle, totalItems, completedItems } = entry;
  const { id, spaceId, name, status } = cycle;
  const progress = { ...cycle, ...entry };
  const change = useUndoableChange();
  const itemsId = useId();
  const headRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (props.isWanted) headRef.current?.scrollIntoView({ block: "nearest" });
  }, [props.isWanted]);

  const start = () =>
    change.mutate({
      run: async (options) => {
        await api.updateCycle(spaceId, id, { startDate: todayKey }, options);
        return `“${name}” starts today`;
      },
    });
  const reopen = () =>
    change.mutate({
      run: async (options) => {
        await api.updateCycle(spaceId, id, { status: "active" }, options);
        return `Reopened “${name}”`;
      },
    });
  const remove = () =>
    change.mutate({
      run: async (options) => {
        await api.deleteCycle(spaceId, id, options);
        const items = totalItems > 0 && `Its ${countOf(totalItems, "item")} stayed in the Space.`;
        return [`Deleted “${name}”.`, items].filter(Boolean).join(" ");
      },
    });

  const isRunning = status === "active" || status === "overdue";
  const hasBoard = props.view.space.modules.some(
    (m) => m.manifest.id === "board" && m.effectiveEnabled,
  );
  const asks = totalItems > completedItems ? "..." : "";
  const entries: MenuEntry[] = [
    ...(hasBoard && props.view.onOpenCycleInView
      ? [
          {
            label: "Open as board",
            icon: Columns3,
            onSelect: () => props.view.onOpenCycleInView?.(id, "kanban"),
          },
          {
            label: "Open as list",
            icon: List,
            onSelect: () => props.view.onOpenCycleInView?.(id, "list"),
          },
        ]
      : []),
    { label: "Edit...", icon: Pencil, onSelect: props.onEdit },
    ...(status === "upcoming" ? [{ label: "Start today", icon: Play, onSelect: start }] : []),
    ...(isRunning ? [{ label: `Finish${asks}`, icon: Check, onSelect: props.onFinish }] : []),
    ...(status === "completed"
      ? [
          cycle.endDate >= todayKey
            ? { label: "Reopen", icon: RotateCcw, onSelect: reopen }
            : { label: "Reopen...", icon: RotateCcw, onSelect: props.onReopen },
        ]
      : []),
  ];

  return (
    <li className="@container">
      <div
        ref={headRef}
        className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2.5 px-4 py-3 @xl:grid-cols-[minmax(0,1fr)_auto_auto]"
      >
        <div className="min-w-0">
          <button
            type="button"
            aria-expanded={isOpen}
            aria-controls={isOpen ? itemsId : undefined}
            onClick={props.onToggle}
            className="group flex max-w-full items-center gap-1 rounded text-left text-sm text-ink-primary focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
          >
            <span className="b4-bidi truncate">{name}</span>
            <ChevronRight
              className={`h-3.5 w-3.5 shrink-0 text-ink-muted group-hover:text-ink-primary ${
                isOpen ? "rotate-90" : ""
              }`}
            />
          </button>
          <CycleWords cycle={progress} todayKey={todayKey} />
        </div>
        <div className="order-last col-span-2 flex items-center gap-4 empty:hidden @xl:order-none @xl:col-span-1 @xl:empty:flex">
          <CycleBar cycle={progress} className="flex-1 @xl:w-24" />
          {status === "overdue" && (
            <button
              type="button"
              aria-label={`Finish "${name}"`}
              onClick={props.onFinish}
              className={SECONDARY_BUTTON}
            >
              Finish...
            </button>
          )}
        </div>
        <Menu
          label={`Actions for "${name}"`}
          groups={[
            { entries },
            {
              entries: [{ label: "Delete", icon: Trash2, danger: true, onSelect: remove }],
            },
          ]}
        />
      </div>
      {isOpen && (
        <div
          id={itemsId}
          className="border-t border-border-subtle bg-surface-base/40 px-3 py-4 @xl:px-4"
        >
          <CycleItems view={props.view} cycle={cycle} />
        </div>
      )}
    </li>
  );
}

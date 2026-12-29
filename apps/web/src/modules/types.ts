import type {
  BootstrapPayload,
  CycleWithProgress,
  EffectiveModuleState,
  Item,
  ItemGroupCounts,
  Label,
  ModuleId,
  PinnedEntry,
  SpaceWithMeta,
  Status,
  SubtaskCount,
} from "@b4work/contracts";
import type { LucideIcon } from "lucide-react";
import type { ComponentType } from "react";
import type { GroupPageRequest } from "../lib/useItemPages.ts";
import type { SpaceFiltersController } from "./board/useSpaceFilters.ts";

export interface ModuleRouteProps {
  bootstrap: BootstrapPayload;
  moduleState: EffectiveModuleState;
  onOpenItem: (itemId: string) => void;
  onOpenFocusWindow?: () => void;
  selectedDateKey?: string;
  onChangeDateKey?: (dateKey: string | undefined) => void;
  selectedView?: string;
  selectedHabitId?: string;
  selectedHabitDate?: string;
}

export interface SpaceViewProps {
  space: SpaceWithMeta;
  allSpaces?: SpaceWithMeta[];
  labels?: Label[];
  pins?: PinnedEntry[];
  items: Item[];
  /** True matching counts per group while some items are not loaded yet. */
  groupCounts?: ItemGroupCounts;
  /** Completed items hidden behind the default two-week cutoff. */
  hiddenCompletedCount?: number;
  /** Completed items hidden behind the two-week cutoff, keyed by status ID. */
  hiddenCompletedByStatus?: Readonly<Record<string, number>>;
  /** Local YYYY-MM-DD date cutoff for the default two-week completed window. */
  recentCompletedCutoff?: string;
  /** True after the user clicked "Show" to reveal older completed items. */
  showOlderCompleted?: boolean;
  /** Reveals completed items older than the default two-week window. */
  onShowOlderCompleted?: () => void;
  /** Opens the "Archive what is done…" dialog for a done status. */
  onArchiveDone?: (status: Status) => void;
  /** True while a page request has failed and needs retry. */
  hasLoadError?: boolean;
  /** Loads more items for one group (or the next page when no filter is given). */
  onLoadGroupMore?: (request: GroupPageRequest) => void;
  /** Whether the next main page is currently loading. */
  isLoadingMore?: boolean;
  /** Group keys currently loading more items. */
  loadingGroupKeys?: ReadonlySet<string>;
  subtaskCounts: Record<string, SubtaskCount>;
  activeBlockerCounts?: Record<string, number>;
  activeBlockingCounts?: Record<string, number>;
  customFieldsEnabled: boolean;
  todayEnabled?: boolean;
  hasActiveFocus?: boolean;
  dailyCapacityMinutes?: number | null;
  agentsEnabled?: boolean;
  cyclesEnabled?: boolean;
  cycles?: readonly CycleWithProgress[];
  initialCycleId?: string;
  initialHabitId?: string;
  initialHabitDate?: string;
  /** Opens a Space's Board or List filtered to a specific cycle. */
  onOpenCycleInView?: (cycleId: string, viewId: "kanban" | "list") => void;
  /** The page's filters. `items` are already filtered: only views that load their own need these. */
  filtering?: SpaceFiltersController;
  /** Where the page wants the view's own controls. Without a page, they show above the view. */
  optionsSlot?: HTMLElement | null;
  onOpenItem: (itemId: string) => void;
}

export interface SpaceViewSlot {
  id: string;
  label: string;
  icon: LucideIcon;
  component: ComponentType<SpaceViewProps>;
}

export interface TodaySectionProps {
  /** The day that the page shows. */
  dateKey: string;
  todayKey: string;
  bootstrap: BootstrapPayload;
  onOpenItem: (itemId: string) => void;
}

export interface TodaySectionSlot {
  id: string;
  order: number;
  title: string;
  /** Leaves the section out on days that are still to come. */
  untilToday?: boolean;
  component: ComponentType<TodaySectionProps>;
}

export interface WebModule {
  id: ModuleId;
  icon: LucideIcon;
  nav?: {
    path: string;
    /** What to press after G to go there. `listPlaces` has the keys of the other pages. */
    key: string;
    badge?: (counts: BootstrapPayload["counts"]) => number | null;
  };
  routeComponent?: ComponentType<ModuleRouteProps>;
  spaceViews?: readonly SpaceViewSlot[];
  todaySection?: TodaySectionSlot;
}

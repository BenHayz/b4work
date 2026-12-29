import type { ModuleId, SpaceWithMeta } from "@b4work/contracts";
import {
  BarChart3,
  Bot,
  Calendar,
  FileText,
  FolderKanban,
  Inbox,
  Kanban,
  LayoutDashboard,
  List,
  RefreshCw,
  Repeat,
  Sun,
  Table2,
  TextCursorInput,
} from "lucide-react";
import { lazyRetry } from "../lib/lazyRetry.tsx";
import type { SpaceViewSlot, WebModule } from "./types.ts";

const TodayView = lazyRetry(() => import("./today/TodayView.tsx"));
const IntakeView = lazyRetry(() => import("./intake/IntakeView.tsx"));
const AgentsView = lazyRetry(() => import("./agents/AgentsView.tsx"));
const SpaceAgentsView = lazyRetry(() => import("./agents/SpaceAgentsView.tsx"));
const BoardListView = lazyRetry(() => import("./board/BoardListView.tsx"));
const BoardKanbanView = lazyRetry(() => import("./board/BoardKanbanView.tsx"));
const BoardTableView = lazyRetry(() => import("./board/BoardTableView.tsx"));
const SpaceCyclesView = lazyRetry(() => import("./cycles/SpaceCyclesView.tsx"));
const CalendarView = lazyRetry(() => import("./calendar/CalendarView.tsx"));
const SpaceCalendarView = lazyRetry(() => import("./calendar/SpaceCalendarView.tsx"));
const HabitsView = lazyRetry(() => import("./habits/HabitsView.tsx"));
const SpaceHabitsView = lazyRetry(() => import("./habits/SpaceHabitsView.tsx"));
const TodayHabitsSection = lazyRetry(() => import("./habits/TodayHabitsSection.tsx"));
const PagesView = lazyRetry(() => import("./pages/PagesView.tsx"));
const SpacePagesView = lazyRetry(() => import("./pages/SpacePagesView.tsx"));
const TodayDailyLogSection = lazyRetry(() => import("./pages/TodayDailyLogSection.tsx"));
const MetricsView = lazyRetry(() => import("./metrics/MetricsView.tsx"));
export const SpaceOverviewView = lazyRetry(() => import("./overview/SpaceOverviewView.tsx"));
export const SpaceProjectsPanel = lazyRetry(() => import("../projects/SpaceProjectsPanel.tsx"));

const ALL_LIGHTWEIGHT_MODULES = [
  TodayView,
  IntakeView,
  AgentsView,
  SpaceAgentsView,
  BoardListView,
  BoardKanbanView,
  BoardTableView,
  SpaceCyclesView,
  CalendarView,
  SpaceCalendarView,
  HabitsView,
  SpaceHabitsView,
  TodayHabitsSection,
  PagesView,
  SpacePagesView,
  TodayDailyLogSection,
  MetricsView,
  SpaceOverviewView,
  SpaceProjectsPanel,
] as const;

const SPACE_VIEW_PRELOADERS: Record<string, { preload: () => Promise<void> }> = {
  overview: SpaceOverviewView,
  projects: SpaceProjectsPanel,
  list: BoardListView,
  kanban: BoardKanbanView,
  table: BoardTableView,
  cycles: SpaceCyclesView,
  calendar: SpaceCalendarView,
  habits: SpaceHabitsView,
  pages: SpacePagesView,
  agents: SpaceAgentsView,
};

const GLOBAL_PATH_PRELOADERS: Record<string, readonly { preload: () => Promise<void> }[]> = {
  "/today": [TodayView, TodayHabitsSection, TodayDailyLogSection],
  "/intake": [IntakeView],
  "/calendar": [CalendarView],
  "/habits": [HabitsView],
  "/pages": [PagesView],
  "/metrics": [MetricsView],
  "/agents": [AgentsView],
};

export const WEB_MODULES: Record<ModuleId, WebModule> = {
  today: {
    id: "today",
    icon: Sun,
    nav: {
      path: "/today",
      key: "T",
      badge: (counts) => (counts.todayAttention > 0 ? counts.todayAttention : null),
    },
    routeComponent: TodayView,
  },
  intake: {
    id: "intake",
    icon: Inbox,
    nav: {
      path: "/intake",
      key: "I",
      badge: (counts) => (counts.intake > 0 ? counts.intake : null),
    },
    routeComponent: IntakeView,
  },
  board: {
    id: "board",
    icon: FolderKanban,
    spaceViews: [
      { id: "list", label: "List", icon: List, component: BoardListView },
      { id: "kanban", label: "Board", icon: Kanban, component: BoardKanbanView },
      { id: "table", label: "Table", icon: Table2, component: BoardTableView },
    ],
  },
  custom_fields: {
    id: "custom_fields",
    icon: TextCursorInput,
  },
  cycles: {
    id: "cycles",
    icon: RefreshCw,
    spaceViews: [{ id: "cycles", label: "Cycles", icon: RefreshCw, component: SpaceCyclesView }],
  },
  calendar: {
    id: "calendar",
    icon: Calendar,
    nav: { path: "/calendar", key: "C" },
    routeComponent: CalendarView,
    spaceViews: [
      { id: "calendar", label: "Calendar", icon: Calendar, component: SpaceCalendarView },
    ],
  },
  habits: {
    id: "habits",
    icon: Repeat,
    nav: { path: "/habits", key: "H" },
    routeComponent: HabitsView,
    spaceViews: [{ id: "habits", label: "Habits", icon: Repeat, component: SpaceHabitsView }],
    todaySection: {
      id: "today_habits",
      order: 10,
      title: "Habits",
      untilToday: true,
      component: TodayHabitsSection,
    },
  },
  pages: {
    id: "pages",
    icon: FileText,
    nav: { path: "/pages", key: "P" },
    routeComponent: PagesView,
    spaceViews: [{ id: "pages", label: "Pages", icon: FileText, component: SpacePagesView }],
    todaySection: {
      id: "today_daily_log",
      order: 20,
      title: "Daily log",
      component: TodayDailyLogSection,
    },
  },
  metrics: {
    id: "metrics",
    icon: BarChart3,
    nav: { path: "/metrics", key: "X" },
    routeComponent: MetricsView,
  },
  agents: {
    id: "agents",
    icon: Bot,
    nav: {
      path: "/agents",
      key: "A",
      badge: (counts) => (counts.pendingProposals > 0 ? counts.pendingProposals : null),
    },
    routeComponent: AgentsView,
    spaceViews: [{ id: "agents", label: "Agents", icon: Bot, component: SpaceAgentsView }],
  },
};

export function getWebModule(id: ModuleId): WebModule {
  return WEB_MODULES[id];
}

/** What the modules that are on in a Space show on its page. */
export function spaceViews({ modules }: Pick<SpaceWithMeta, "modules">): SpaceViewSlot[] {
  return modules
    .filter(({ effectiveEnabled }) => effectiveEnabled)
    .flatMap(({ manifest }) => getWebModule(manifest.id).spaceViews ?? []);
}

/** The tabs on the page of a Space. It always has the overview and projects. */
export function spaceTabs(
  entry: Pick<SpaceWithMeta, "modules">,
): Pick<SpaceViewSlot, "id" | "label" | "icon">[] {
  return [
    { id: "overview", label: "Overview", icon: LayoutDashboard },
    { id: "projects", label: "Projects", icon: FolderKanban },
    ...spaceViews(entry),
  ];
}

/** Preloads all lightweight module views (leaving the rich-text editor separate). */
export function preloadModuleViews(): Promise<void> {
  return Promise.allSettled(ALL_LIGHTWEIGHT_MODULES.map((mod) => mod.preload())).then(
    () => undefined,
  );
}

/** Preloads the chunk(s) needed for a Space view (or all Space views if `?view=` is omitted). */
export function preloadSpaceView(viewId?: string): Promise<void> {
  const preloader = viewId ? SPACE_VIEW_PRELOADERS[viewId] : undefined;
  if (preloader) {
    return preloader.preload().catch(() => {});
  }
  return Promise.allSettled(Object.values(SPACE_VIEW_PRELOADERS).map((mod) => mod.preload())).then(
    () => undefined,
  );
}

/** Preloads the chunk(s) for a global module pathname such as `/today` or `/intake`. */
export function preloadGlobalModulePath(pathname: string): Promise<void> | null {
  const mods = GLOBAL_PATH_PRELOADERS[pathname];
  if (!mods) return null;
  return Promise.allSettled(mods.map((mod) => mod.preload())).then(() => undefined);
}

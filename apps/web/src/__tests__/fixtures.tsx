import type {
  BootstrapPayload,
  FocusSession,
  Item,
  Label,
  Page,
  Space,
  SpaceWithMeta,
  Status,
} from "@b4work/contracts";
import { ONBOARDING_PRESETS, resolveEffectiveModules } from "@b4work/modules";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { ToastProvider } from "../lib/toast.tsx";

/** The day of all tests, see `tests/setup/clock.mts`. */
export const TODAY = "2026-12-22";

const RECORD = {
  createdAt: "2026-12-20T09:00:00.000Z",
  updatedAt: "2026-12-20T09:00:00.000Z",
  deletedAt: null,
};

/** A task with this title, which is also its id. */
export const makeItem = (title: string, overrides: Partial<Item> = {}): Item => ({
  id: title,
  spaceId: "space-default",
  listId: "list-default",
  cycleId: null,
  type: "task",
  title,
  description: "",
  statusId: null,
  priority: "none",
  labelIds: [],
  blockedByIds: [],
  waitingOn: null,
  waitingNote: null,
  agentRef: null,
  repeatRule: null,
  scheduledFor: null,
  dueAt: null,
  estimatedMinutes: null,
  daySlot: null,
  parentId: null,
  position: "a0",
  fields: {},
  meta: {},
  source: "user",
  externalRef: null,
  version: 1,
  completedAt: null,
  archivedAt: null,
  ...RECORD,
  ...overrides,
});

/** A page with this title, which is also its id. */
export const makePage = (title: string, overrides: Partial<Page> = {}): Page => ({
  id: title,
  spaceId: "space-default",
  listId: null,
  kind: "doc",
  dateKey: null,
  title,
  contentMd: "",
  linkedItemId: null,
  version: 1,
  ...RECORD,
  ...overrides,
});

/** A focus timer of 25 minutes, five minutes after its start. */
export const makeFocusSession = (overrides: Partial<FocusSession> = {}): FocusSession => ({
  id: "focus",
  spaceId: null,
  itemId: null,
  label: "",
  plannedMinutes: 25,
  actualMinutes: 0,
  status: "running",
  dateKey: TODAY,
  startedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
  endedAt: null,
  pausedAt: null,
  pausedMs: 0,
  checkedInAt: null,
  note: "",
  ...RECORD,
  ...overrides,
});

export const makeLabel = (id: string, name: string, spaceId: string | null = null): Label => ({
  id,
  spaceId,
  name,
  color: "#f97316",
  ...RECORD,
});

/** A Space with one status of each kind, and every module switched on. */
export function makeSpace(
  id: string,
  name: string,
  { settings = {}, ...overrides }: Partial<SpaceWithMeta> & Partial<Pick<Space, "settings">> = {},
): SpaceWithMeta {
  const status = (statusId: string, statusName: string, group: Status["group"]): Status => ({
    id: statusId,
    spaceId: id,
    group,
    name: statusName,
    color: "#3b82f6",
    position: 0,
    isDefault: group === "todo",
  });
  return {
    space: {
      id,
      slug: id,
      name,
      description: "",
      icon: "folder",
      color: "#6366f1",
      template: "project",
      repoPath: null,
      position: 0,
      settings,
      version: 1,
      archivedAt: null,
      ...RECORD,
    },
    statuses: [
      status("todo", "Todo", "todo"),
      status("doing", "In Progress", "in_progress"),
      status("done", "Done", "done"),
      status("canceled", "Canceled", "canceled"),
    ],
    modules: resolveEffectiveModules([]),
    fieldDefinitions: [],
    itemCount: 0,
    ...overrides,
  };
}

export const makeBootstrap = (overrides: Partial<BootstrapPayload> = {}): BootstrapPayload => ({
  version: "1.0.0",
  isFirstRun: false,
  todayDateKey: TODAY,
  modules: resolveEffectiveModules([]),
  presets: [...ONBOARDING_PRESETS],
  spaceTemplates: [],
  spaces: [],
  labels: [],
  pins: [],
  activeCommands: [],
  recentEvents: [],
  activeFocusSession: null,
  inboxListId: null,
  counts: {
    intake: 0,
    later: 0,
    today: 0,
    todayAttention: 0,
    needsMe: 0,
    waitingOnAgents: 0,
    pendingProposals: 0,
    openItems: 0,
    pages: 0,
  },
  ...overrides,
});

/** The answer of the server with these items, when there are no more. */
export const itemPage = (items: Item[]) => ({
  items,
  total: items.length,
  hasMore: false,
  subtaskCounts: {},
});

/** A Smart View item page for mocked `api.runSmartView` responses. */
export const smartViewPage = (
  items: Item[],
  overrides: Partial<{
    viewId: string;
    name: string;
    builtin: boolean;
    missingSpace: boolean;
    total: number;
    hasMore: boolean;
    activeBlockerCounts: Record<string, number>;
    activeBlockingCounts: Record<string, number>;
  }> = {},
) => ({
  viewId: overrides.viewId ?? "builtin:high_priority",
  name: overrides.name ?? "High priority",
  builtin: overrides.builtin ?? true,
  missingSpace: overrides.missingSpace ?? false,
  items,
  total: overrides.total ?? items.length,
  hasMore: overrides.hasMore ?? false,
  subtaskCounts: {},
  activeBlockerCounts: overrides.activeBlockerCounts ?? {},
  ...(overrides.activeBlockingCounts
    ? { activeBlockingCounts: overrides.activeBlockingCounts }
    : {}),
});

/** Shows something as in the app, with its messages. */
export function show(ui: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <ToastProvider>{ui}</ToastProvider>
    </QueryClientProvider>,
  );
  return { client, ...view };
}

/** The titles in a list or a table, from top to bottom. */
export const shownItems = () =>
  [...document.querySelectorAll<HTMLElement>("[data-kb-item-id]")].map(
    (row) => row.dataset.kbItemId,
  );

/** Opens an ActionPicker button and picks an option by its visible name. */
export function pickFromActionPicker(
  triggerLabel: string | RegExp,
  optionName: string | RegExp,
  container?: HTMLElement,
) {
  const scope = container ? within(container) : screen;
  fireEvent.click(scope.getByRole("button", { name: triggerLabel }));
  const listbox = screen.getByRole("listbox", { name: triggerLabel });
  fireEvent.click(within(listbox).getByRole("option", { name: optionName }));
}

// @vitest-environment happy-dom
import type { BootstrapPayload, Item, SpaceWithMeta } from "@b4work/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { ToastProvider } from "../lib/toast.tsx";
import IntakeView from "../modules/intake/IntakeView.tsx";
import { ViewsPage } from "../shell/ViewsPage.tsx";

const navigateMock = vi.fn();

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => navigateMock,
  useSearch: () => ({}),
  useRouterState: () => "/today",
  Link: ({ children, ...rest }: { children: ReactNode; [k: string]: unknown }) => (
    <a {...rest}>{children}</a>
  ),
}));

function renderWithQuery(ui: ReactNode) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>{ui}</ToastProvider>
    </QueryClientProvider>,
  );
}

function makeSpaceMeta(): SpaceWithMeta {
  return {
    space: {
      id: "sp-1",
      slug: "work",
      name: "Work",
      description: "",
      icon: "folder",
      color: "#6366f1",
      template: "project",
      repoPath: null,
      position: 0,
      settings: {},
      version: 1,
      archivedAt: null,
      deletedAt: null,
      createdAt: "2026-12-20T00:00:00.000Z",
      updatedAt: "2026-12-20T00:00:00.000Z",
    },
    statuses: [
      {
        id: "st-todo",
        spaceId: "sp-1",
        group: "todo",
        name: "Todo",
        color: "#6366f1",
        position: 0,
        isDefault: true,
      },
      {
        id: "st-prog",
        spaceId: "sp-1",
        group: "in_progress",
        name: "In Progress",
        color: "#f59e0b",
        position: 1,
        isDefault: false,
      },
      {
        id: "st-done",
        spaceId: "sp-1",
        group: "done",
        name: "Done",
        color: "#10b981",
        position: 2,
        isDefault: false,
      },
    ],
    modules: [
      {
        manifest: {
          id: "cycles",
          name: "Focus Cycles",
          shortDescription: "Cycles",
          description: "Cycles",
          category: "planning",
          scope: "both",
          icon: "refresh-cw",
          version: "1.1.0",
          defaultMode: "enabled",
          dependsOn: [],
          globalNavLabel: null,
          spaceViews: ["cycles"],
        },
        globalMode: "enabled",
        globalEnabled: true,
        spaceOverride: null,
        effectiveEnabled: true,
        settings: {},
      },
    ],
    fieldDefinitions: [],
    itemCount: 0,
  };
}

function makeItem(overrides: Partial<Item> = {}): Item {
  return {
    id: "item-1",
    spaceId: "sp-1",
    cycleId: null,
    type: "task",
    title: "Default Task",
    description: "",
    statusId: "st-todo",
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
    deletedAt: null,
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-20T00:00:00.000Z",
    ...overrides,
  };
}

function makeBootstrap(overrides: Partial<BootstrapPayload> = {}): BootstrapPayload {
  return {
    version: "1.1.0",
    isFirstRun: false,
    todayDateKey: "2026-12-22",
    modules: [
      {
        manifest: {
          id: "today",
          name: "Today",
          shortDescription: "Today",
          description: "Today",
          category: "daily",
          scope: "global",
          icon: "sun",
          version: "1.1.0",
          defaultMode: "enabled",
          dependsOn: [],
          globalNavLabel: "Today",
          spaceViews: [],
        },
        globalMode: "enabled",
        globalEnabled: true,
        spaceOverride: null,
        effectiveEnabled: true,
        settings: {},
      },
      {
        manifest: {
          id: "pages",
          name: "Pages",
          shortDescription: "Pages",
          description: "Pages",
          category: "knowledge",
          scope: "both",
          icon: "file-text",
          version: "1.1.0",
          defaultMode: "enabled",
          dependsOn: [],
          globalNavLabel: "Pages",
          spaceViews: [],
        },
        globalMode: "enabled",
        globalEnabled: true,
        spaceOverride: null,
        effectiveEnabled: true,
        settings: {},
      },
    ],
    presets: [],
    spaceTemplates: [],
    activeCommands: [],
    spaces: [makeSpaceMeta()],
    labels: [],
    pins: [
      {
        entityType: "item",
        id: "pin-item-1",
        title: "Pinned Launch Spec",
        spaceId: "sp-1",
        spaceSlug: "work",
        spaceColor: "#6366f1",
        completed: false,
        pinnedAt: "2026-12-22T00:00:00.000Z",
      },
    ],
    smartViews: [
      {
        id: "sv-urgent-work",
        name: "Urgent Work Slice",
        icon: "filter",
        color: "#6366f1",
        filter: {
          spaceIds: ["sp-1"],
          statusGroups: [],
          priorities: ["urgent"],
          waitingOn: [],
          labelIds: [],
          noLabel: false,
          planned: [],
          dueWindows: [],
          estimates: [],
          createdWindow: "any",
          updatedWindow: "any",
          completedWindow: "any",
          blockedState: "all",
          includeCompleted: false,
        },
        groupBy: "none",
        sortBy: null,
        sortDir: "asc",
        createdAt: "2026-12-22T00:00:00.000Z",
        updatedAt: "2026-12-22T00:00:00.000Z",
      },
    ],
    activeCycles: [
      {
        id: "cyc-1",
        spaceId: "sp-1",
        spaceName: "Work",
        spaceSlug: "work",
        spaceColor: "#6366f1",
        name: "Sprint 18",
        status: "active",
        startDate: "2026-12-20",
        endDate: "2026-12-26",
        completedItems: 2,
        totalItems: 4,
        inProgressItems: 1,
        percentComplete: 50,
      },
    ],
    recentEvents: [],
    activeFocusSession: null,
    counts: {
      intake: 0,
      today: 0,
      todayAttention: 0,
      needsMe: 0,
      waitingOnAgents: 0,
      pendingProposals: 0,
      later: 0,
      openItems: 0,
      pages: 0,
    },
    ...overrides,
  };
}

describe("Wave 18B & 18C (v1.1.0) Daily-Driver View Craft & Cmd+K v1.1", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    navigateMock.mockReset();
  });

  it("ViewsPage syncs initialViewId", async () => {
    const onSelectViewId = vi.fn();
    const boot = makeBootstrap();
    // ViewsPage honors initialViewId and notifies onSelectViewId
    vi.spyOn(api, "runSmartView").mockResolvedValue({
      viewId: "builtin:archived",
      name: "Archived",
      builtin: true,
      missingSpace: false,
      items: [],
      total: 0,
      hasMore: false,
      subtaskCounts: {},
      activeBlockerCounts: {},
    });
    renderWithQuery(
      <ViewsPage
        bootstrap={boot}
        initialViewId="builtin:archived"
        onSelectViewId={onSelectViewId}
        onOpenItem={() => {}}
      />,
    );
    expect(screen.getByRole("button", { name: "Archived" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    fireEvent.click(screen.getByRole("button", { name: "Blocked" }));
    expect(onSelectViewId).toHaveBeenCalledWith("builtin:blocked");
  });

  it("Wave 18.5 Opus regressions: ViewsPage resets on Back", async () => {
    const boot = makeBootstrap();

    // Opus SF-8: ViewsPage resets to High Priority when Back transitions initialViewId to undefined
    vi.spyOn(api, "runSmartView").mockResolvedValue({
      viewId: "builtin:archived",
      name: "Archived",
      builtin: true,
      missingSpace: false,
      items: [],
      total: 0,
      hasMore: false,
      subtaskCounts: {},
      activeBlockerCounts: {},
    });
    const { rerender, unmount: unmountViews } = renderWithQuery(
      <ViewsPage bootstrap={boot} initialViewId="builtin:archived" onOpenItem={() => {}} />,
    );
    expect(screen.getByRole("button", { name: "Archived" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    rerender(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <ToastProvider>
          <ViewsPage bootstrap={boot} initialViewId={undefined} onOpenItem={() => {}} />
        </ToastProvider>
      </QueryClientProvider>,
    );
    expect(screen.getByRole("button", { name: "High priority" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    unmountViews();

    // Opus NEW-MF-3: mixed bulk "Schedule Today" (waitingOn="date" + waitingOn="me") passes ONE shared batchId!
    const dateItem = makeItem({
      id: "mix-date-1",
      title: "Date Parked",
      spaceId: "sp-1",
      waitingOn: "date",
      scheduledFor: null,
    });
    const meItem = makeItem({
      id: "mix-me-1",
      title: "Me Personal Parked",
      spaceId: null,
      waitingOn: "me",
      scheduledFor: null,
    });
    vi.spyOn(api, "listItems").mockImplementation(async (params) => {
      if (params?.waitingOn === "date") {
        return { items: [dateItem], total: 1, hasMore: false, subtaskCounts: {} };
      }
      if (params?.unscheduled) {
        return { items: [meItem], total: 1, hasMore: false, subtaskCounts: {} };
      }
      return { items: [], total: 0, hasMore: false, subtaskCounts: {} };
    });
    const bulkSpy = vi.spyOn(api, "bulkUpdateItems").mockImplementation(async (inp, opts) => ({
      batchId: opts?.batchId ?? "fallback-batch",
      updatedCount: inp.ids.length,
    }));
    const undoBatchSpy = vi.spyOn(api, "undoBatch").mockResolvedValue({ events: [] });

    renderWithQuery(
      <IntakeView
        bootstrap={boot}
        moduleState={boot.modules[0] as BootstrapPayload["modules"][number]}
        onOpenItem={() => {}}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: /Later \(2\)/i }));
    fireEvent.click(await screen.findByLabelText('Select "Date Parked"'));
    fireEvent.click(await screen.findByLabelText('Select "Me Personal Parked"'));
    fireEvent.click(screen.getByRole("button", { name: "Bulk set schedule" }));
    fireEvent.click(
      within(screen.getByRole("listbox", { name: "Bulk set schedule" })).getByRole("option", {
        name: "Today",
      }),
    );
    await waitFor(() => {
      expect(bulkSpy).toHaveBeenCalledTimes(1);
    });
    const b1 = bulkSpy.mock.calls[0]?.[1]?.batchId;
    expect(b1).toBeTruthy();
    expect(bulkSpy.mock.calls[0]?.[0].ids).toEqual(["mix-me-1", "mix-date-1"]);
    expect(bulkSpy.mock.calls[0]?.[0].patch.waitingOn).toBeUndefined();
    expect(bulkSpy.mock.calls[0]?.[0].patch.scheduledFor).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    await waitFor(() => {
      expect(undoBatchSpy).toHaveBeenCalledWith(b1);
    });
  });
});

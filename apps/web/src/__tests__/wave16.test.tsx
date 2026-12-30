import type { BootstrapPayload, FieldDefinition, Item, SpaceWithMeta } from "@b4work/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { ToastProvider, useToast } from "../lib/toast.tsx";
import { ViewsPage } from "../shell/ViewsPage.tsx";

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
  Link: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <a {...rest}>{children}</a>
  ),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  if (typeof globalThis.localStorage?.clear === "function") {
    globalThis.localStorage.clear();
  }
});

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

function makeSpaceMeta(fields: FieldDefinition[] = []): SpaceWithMeta {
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
      settings: { savedViews: [], itemTemplates: [] },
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
        name: "To Do",
        color: "#6366f1",
        position: 0,
        isDefault: true,
      },
    ],
    fieldDefinitions: fields,
    modules: [],
    itemCount: 1,
  };
}

function makeItem(overrides: Partial<Item> = {}): Item {
  return {
    id: "item-1",
    spaceId: "sp-1",
    listId: "list-1",
    cycleId: null,
    type: "task",
    title: "Test Task",
    description: "",
    statusId: "st-todo",
    priority: "medium",
    labelIds: [],
    blockedByIds: [],
    waitingOn: null,
    waitingNote: null,
    agentRef: null,
    repeatRule: null,
    scheduledFor: "2026-12-22",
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
    version: "0.8.0",
    isFirstRun: false,
    todayDateKey: "2026-12-22",
    modules: [
      {
        manifest: {
          id: "today",
          name: "Today",
          shortDescription: "Daily focus",
          description: "Daily focus",
          category: "daily",
          scope: "global",
          icon: "sun",
          version: "1",
          defaultMode: "enabled",
          dependsOn: [],
          globalNavLabel: "Today",
          spaceViews: [],
        },
        globalMode: "enabled",
        globalEnabled: true,
        effectiveEnabled: true,
        spaceOverride: null,
        settings: {},
      },
      {
        manifest: {
          id: "habits",
          name: "Habits",
          shortDescription: "Gentle habits",
          description: "Gentle habits",
          category: "daily",
          scope: "both",
          icon: "flame",
          version: "1",
          defaultMode: "enabled",
          dependsOn: [],
          globalNavLabel: "Habits",
          spaceViews: [],
        },
        globalMode: "enabled",
        globalEnabled: true,
        effectiveEnabled: true,
        spaceOverride: null,
        settings: {},
      },
    ],
    presets: [
      {
        id: "custom",
        name: "Balanced",
        description: "Calm default",
        enabledModules: ["today"],
      },
      {
        id: "minimal_daily",
        name: "Minimal",
        description: "Simple daily",
        enabledModules: ["today"],
      },
    ],
    spaces: [makeSpaceMeta()],
    spaceTemplates: [],
    labels: [],
    pins: [],
    smartViews: [],
    activeCommands: [],
    activeFocusSession: null,
    inboxListId: null,
    counts: {
      intake: 0,
      today: 1,
      todayAttention: 1,
      openItems: 1,
      pages: 0,
      needsMe: 0,
      waitingOnAgents: 0,
      pendingProposals: 0,
      later: 0,
    },
    recentEvents: [],
    ...overrides,
  };
}

describe("Wave 16B (v0.9b) Daily-Driver Trust, Archive Recovery, Global Cmd+Z & View Craft", () => {
  it("ViewsPage Archived lens lists archived items, restores in 1 click with Undo toast, and supports Load more", async () => {
    const archivedItem = makeItem({
      id: "arch-1",
      title: "Archived Idea",
      archivedAt: "2026-12-21T12:00:00.000Z",
    });
    const page2Item = makeItem({
      id: "arch-2",
      title: "Older Archived Idea",
      archivedAt: "2026-12-19T12:00:00.000Z",
    });

    const runViewSpy = vi.spyOn(api, "runSmartView").mockImplementation(async (viewId, params) => {
      if (viewId === "builtin:archived" && (params?.offset ?? 0) === 0) {
        return {
          viewId,
          name: "Archived",
          builtin: true,
          missingSpace: false,
          items: [archivedItem],
          total: 2,
          hasMore: true,
          subtaskCounts: {},
          activeBlockerCounts: {},
          activeBlockingCounts: {},
        };
      }
      if (viewId === "builtin:archived" && params?.offset === 200) {
        return {
          viewId,
          name: "Archived",
          builtin: true,
          missingSpace: false,
          items: [page2Item],
          total: 2,
          hasMore: false,
          subtaskCounts: {},
          activeBlockerCounts: {},
          activeBlockingCounts: {},
        };
      }
      return {
        viewId,
        name: "View",
        builtin: true,
        missingSpace: false,
        items: [],
        total: 0,
        hasMore: false,
        subtaskCounts: {},
        activeBlockerCounts: {},
        activeBlockingCounts: {},
      };
    });
    const updateSpy = vi
      .spyOn(api, "updateItem")
      .mockResolvedValue({ item: { ...archivedItem, archivedAt: null, version: 2 } });
    vi.spyOn(api, "listEvents").mockResolvedValue({ events: [] });

    renderWithQuery(<ViewsPage bootstrap={makeBootstrap()} onOpenItem={() => {}} />);

    fireEvent.click(screen.getByRole("button", { name: "Archived" }));
    await waitFor(() => {
      expect(screen.getByText("Archived Idea")).toBeTruthy();
    });
    expect(runViewSpy).toHaveBeenCalledWith(
      "builtin:archived",
      expect.objectContaining({ offset: 0 }),
    );

    // Load more loads page 2 cleanly!
    fireEvent.click(screen.getByRole("button", { name: /Load more \(1 remaining\)/i }));
    await waitFor(() => {
      expect(screen.getByText("Older Archived Idea")).toBeTruthy();
    });

    // 1-click Restore sends archivedAt: null and shows confirmation toast
    fireEvent.click(screen.getAllByRole("button", { name: "Restore" })[0] as HTMLElement);
    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledWith(
        "arch-1",
        expect.objectContaining({ archivedAt: null }),
        { batchId: expect.any(String) },
      );
      expect(screen.getByText('Restored "Archived Idea"')).toBeTruthy();
    });
  });

  it("Opus v0.8.5 regression (NMF-1 + NSF-1): extractMarkdownHeadings handles deep > nesting in linear time and preserves headings between inline-code <!-- and -->", async () => {
    const { extractMarkdownHeadings } = await import("@b4work/contracts/wikiLinks");
    const t0 = performance.now();
    const deep = extractMarkdownHeadings(`${"> ".repeat(200)}quoted reply\n\n# Real Heading`);
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(1_000);
    expect(deep.map((h) => h.text)).toEqual(["Real Heading"]);

    const headings = extractMarkdownHeadings(
      "<!-- # Not a heading -->\nWith a line below\n===\n\n# Alpha\n\n# Beta\n\n# Alpha\n",
    );
    expect(headings.map(({ level, text, occurrence }) => [level, text, occurrence])).toEqual([
      [1, "With a line below", 0],
      [1, "Alpha", 0],
      [1, "Beta", 0],
      [1, "Alpha", 1],
    ]);

    const codeComment = extractMarkdownHeadings(
      "Use `<!--` to open.\n\n# Install\n\n## Usage\n\nClose with `-->`.\n\n# FAQ\n\n## foo_bar_baz",
    );
    expect(codeComment.map((h) => h.text)).toEqual(["Install", "Usage", "FAQ", "foo_bar_baz"]);

    // Opus v0.9 SF-4 / v0.9.5 NSF-2: strictly O(n) linear time on 100k spaces (heading & plain line!)
    const t1 = performance.now();
    extractMarkdownHeadings(`# ${" ".repeat(3200)}\u2028`);
    const bigHeading = extractMarkdownHeadings(`# a${" ".repeat(100_000)}b`);
    const bigPlain = extractMarkdownHeadings(`a${" ".repeat(100_000)}b`);
    expect(performance.now() - t1).toBeLessThan(1_000);
    expect(bigHeading.map((h) => h.text)).toEqual(["a b"]);
    expect(bigPlain).toEqual([]);

    // Opus v0.9 SF-5: code fence inside an HTML comment MUST NOT hide subsequent headings!
    const fenceInComment = extractMarkdownHeadings("<!--\n```\n-->\n# After Comment Fence");
    expect(fenceInComment.map((h) => h.text)).toEqual(["After Comment Fence"]);

    // Opus v1.0.0 SF-6: pathological 50k `[`/`[[` heading completes in linear time!
    const t2 = performance.now();
    const bigBrackets = extractMarkdownHeadings(`# ${"[[".repeat(25_000)}`);
    expect(performance.now() - t2).toBeLessThan(1_000);
    expect(bigBrackets).toHaveLength(1);
  });

  it("has an undo icon only on messages that undo something", async () => {
    function ToastProbe() {
      const t = useToast();
      return (
        <div>
          <button
            type="button"
            onClick={() =>
              t.push({ tone: "success", message: "Saved", actionLabel: "Open", onAction: () => {} })
            }
          >
            Push Open
          </button>
          <button
            type="button"
            onClick={() =>
              t.push({ tone: "info", message: "Deleted", actionLabel: "Undo", onAction: () => {} })
            }
          >
            Push Undo
          </button>
        </div>
      );
    }
    render(
      <ToastProvider>
        <ToastProbe />
      </ToastProvider>,
    );
    fireEvent.click(screen.getByText("Push Open"));
    const openBtn = await screen.findByRole("button", { name: "Open" });
    expect(openBtn.querySelector("svg")).toBeNull();
    fireEvent.click(screen.getByText("Push Undo"));
    const undoBtn = await screen.findByRole("button", { name: "Undo" });
    expect(undoBtn.querySelector("svg")).not.toBeNull();
  });
});

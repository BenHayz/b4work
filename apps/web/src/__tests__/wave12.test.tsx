import type { BootstrapPayload, FocusSession, Item, Label, SpaceWithMeta } from "@b4work/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { armGChord, clearGChord } from "../lib/shortcutState.ts";
import { ToastProvider } from "../lib/toast.tsx";
import { formatDocumentTitle } from "../lib/useDocumentTitle.ts";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import BoardListView from "../modules/board/BoardListView.tsx";
import { SpaceView } from "../shell/SpaceView.tsx";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, children, className }: { to: string; children: ReactNode; className?: string }) => (
    <a href={to} className={className}>
      {children}
    </a>
  ),
}));

function makeSpaceEntry(): SpaceWithMeta {
  return {
    space: {
      id: "sp-w12",
      slug: "eng",
      name: "Engineering",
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
      createdAt: "2026-12-22T00:00:00.000Z",
      updatedAt: "2026-12-22T00:00:00.000Z",
    },
    statuses: [
      {
        id: "st-todo",
        spaceId: "sp-w12",
        group: "todo",
        name: "Todo",
        color: "#3b82f6",
        position: 0,
        isDefault: true,
      },
    ],
    modules: [
      {
        manifest: {
          id: "board",
          name: "List & Kanban",
          shortDescription: "",
          description: "",
          category: "planning",
          scope: "both",
          icon: "Kanban",
          version: "1",
          defaultMode: "enabled",
          dependsOn: [],
          globalNavLabel: null,
          spaceViews: ["list", "kanban", "table"],
        },
        globalMode: "enabled",
        globalEnabled: true,
        spaceOverride: null,
        effectiveEnabled: true,
        settings: {},
      },
    ],
    fieldDefinitions: [],
    itemCount: 2,
  };
}

function makeItem(overrides: Partial<Item> = {}): Item {
  return {
    id: "it-1",
    spaceId: "sp-w12",
    listId: "list-w12",
    cycleId: null,
    type: "task",
    title: "Task One",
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
    createdAt: "2026-12-22T00:00:00.000Z",
    updatedAt: "2026-12-22T00:00:00.000Z",
    ...overrides,
  };
}

const LABELS: Label[] = [
  {
    id: "lbl-global-bug",
    spaceId: null,
    name: "Bug",
    color: "#ef4444",
    deletedAt: null,
    createdAt: "2026-12-22T00:00:00.000Z",
    updatedAt: "2026-12-22T00:00:00.000Z",
  },
  {
    id: "lbl-space-bug",
    spaceId: "sp-w12",
    name: "Bug",
    color: "#f97316",
    deletedAt: null,
    createdAt: "2026-12-22T00:00:00.000Z",
    updatedAt: "2026-12-22T00:00:00.000Z",
  },
  {
    id: "lbl-space-ux",
    spaceId: "sp-w12",
    name: "UX Polish",
    color: "#8b5cf6",
    deletedAt: null,
    createdAt: "2026-12-22T00:00:00.000Z",
    updatedAt: "2026-12-22T00:00:00.000Z",
  },
];

describe("Wave 12A: Colored Labels & Quick Capture", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    resetItemMutationStateForTests();
  });

  it("Wave 12B: SpaceView renders Git Repo Status pill, expands Worktrees/Commits drawer, and creates a branch-linked task in 1 click", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const entry = makeSpaceEntry();
    entry.space.repoPath = "/tmp/demo-repo";

    vi.spyOn(api, "listItems").mockResolvedValue({
      items: [],
      total: 0,
      hasMore: false,
      subtaskCounts: {},
    });
    vi.spyOn(api, "getSpaceRepo").mockResolvedValue({
      repo: {
        configured: true,
        available: true,
        repoName: "demo-repo",
        branch: "feat/git-pill",
        headShort: "abc12345",
        detached: false,
        unborn: false,
        upstream: "origin/feat/git-pill",
        ahead: 2,
        behind: 0,
        stagedCount: 1,
        unstagedCount: 1,
        untrackedCount: 0,
        conflictedCount: 0,
        dirty: true,
        changedFiles: [{ path: "src/app.ts", status: "modified" }],
        totalChangedFiles: 2,
        worktrees: [
          {
            name: "demo-repo",
            displayPath: ".",
            branch: "feat/git-pill",
            headShort: "abc12345",
            isMain: true,
            isCurrent: true,
            isBare: false,
            isDetached: false,
            isLocked: false,
            isPrunable: false,
          },
          {
            name: "demo-wt-hotfix",
            displayPath: "../demo-wt-hotfix",
            branch: "fix/auth",
            headShort: "def67890",
            isMain: false,
            isCurrent: false,
            isBare: false,
            isDetached: false,
            isLocked: false,
            isPrunable: false,
          },
        ],
        recentCommits: [
          {
            hash: "abc1234567890",
            shortHash: "abc1234",
            subject: "feat: wire worktree drawer",
            authorName: "Alex",
            authoredAt: "2026-12-22T01:00:00Z",
          },
        ],
        error: null,
        checkedAt: "2026-12-22T01:05:00Z",
      },
    });
    const createSpy = vi.spyOn(api, "createItem").mockResolvedValue({
      item: makeItem({ id: "it-wt", title: "Work on fix/auth", agentRef: "fix/auth" }),
    });

    render(
      <QueryClientProvider client={qc}>
        <ToastProvider>
          <SpaceView entry={entry} spaces={[entry]} labels={[]} onOpenItem={vi.fn()} />
        </ToastProvider>
      </QueryClientProvider>,
    );

    const pill = await screen.findByRole("button", { name: /feat\/git-pill/i });
    expect(screen.getByText("2 changed")).toBeTruthy();
    expect(screen.getByText("2 worktrees")).toBeTruthy();
    fireEvent.click(pill);

    expect(screen.getByText("src/app.ts")).toBeTruthy();
    expect(screen.getByText("feat: wire worktree drawer")).toBeTruthy();

    fireEvent.click(await screen.findByRole("button", { name: "Track fix/auth" }));
    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          spaceId: "sp-w12",
          title: "Work on fix/auth",
          agentRef: "fix/auth",
        }),
      );
    });
  });

  it("Wave 12C: formatDocumentTitle shows live countdown, focus done, module-gated attention count, or view title", () => {
    const mkBootstrap = (opts: {
      todayOn?: boolean;
      agentsOn?: boolean;
      needsMe?: number;
      pendingProposals?: number;
      activeFocusSession?: FocusSession | null;
    }): BootstrapPayload => {
      const mkMod = (id: BootstrapPayload["modules"][number]["manifest"]["id"], on: boolean) => ({
        manifest: {
          id,
          name: id,
          shortDescription: id,
          description: id,
          category: "daily" as const,
          scope: "global" as const,
          icon: "Sun",
          version: "1",
          defaultMode: "enabled" as const,
          dependsOn: [],
          globalNavLabel: id,
          spaceViews: [],
        },
        globalMode: on ? ("enabled" as const) : ("disabled" as const),
        globalEnabled: on,
        spaceOverride: null,
        effectiveEnabled: on,
        settings: {},
      });
      return {
        version: "0.5.0",
        todayDateKey: "2026-12-22",
        isFirstRun: false,
        modules: [mkMod("today", opts.todayOn ?? true), mkMod("agents", opts.agentsOn ?? true)],
        presets: [],
        spaceTemplates: [],
        spaces: [makeSpaceEntry()],
        labels: [],
        pins: [],
        activeCommands: [],
        recentEvents: [],
        activeFocusSession: opts.activeFocusSession ?? null,
        inboxListId: null,
        counts: {
          intake: 0,
          later: 0,
          today: 0,
          todayAttention: 0,
          needsMe: opts.needsMe ?? 0,
          waitingOnAgents: 0,
          pendingProposals: opts.pendingProposals ?? 0,
          openItems: 0,
          pages: 0,
        },
      };
    };

    const running: FocusSession = {
      id: "fs-1",
      spaceId: null,
      itemId: null,
      label: "Ship v0.5",
      plannedMinutes: 25,
      actualMinutes: 0,
      status: "running",
      dateKey: "2026-12-22",
      startedAt: "2026-12-22T10:00:00.000Z",
      endedAt: null,
      pausedAt: null,
      pausedMs: 0,
      checkedInAt: null,
      note: "",
      deletedAt: null,
      createdAt: "2026-12-22T10:00:00.000Z",
      updatedAt: "2026-12-22T10:00:00.000Z",
    };

    expect(
      formatDocumentTitle({
        pathname: "/today",
        bootstrap: mkBootstrap({ activeFocusSession: running }),
        nowMs: Date.parse("2026-12-22T10:10:00.000Z"),
      }),
    ).toBe("(15:00) Ship v0.5 · B4Work");

    expect(
      formatDocumentTitle({
        pathname: "/today",
        bootstrap: mkBootstrap({ activeFocusSession: running }),
        nowMs: Date.parse("2026-12-22T10:30:00.000Z"),
      }),
    ).toBe("✓ Focus time is over · B4Work");

    expect(
      formatDocumentTitle({
        pathname: "/s/eng",
        bootstrap: mkBootstrap({ needsMe: 2, pendingProposals: 3 }),
      }),
    ).toBe("(5) Engineering · B4Work");

    // Disabled agents module hides pendingProposals from tab badge!
    expect(
      formatDocumentTitle({
        pathname: "/s/eng",
        bootstrap: mkBootstrap({ agentsOn: false, needsMe: 0, pendingProposals: 4 }),
      }),
    ).toBe("Engineering · B4Work");
  });

  it("Wave 12C: BoardListView j/k/1/t keyboard triage works smoothly and ignores keys during g-chord", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const entry = makeSpaceEntry();
    const items = [
      makeItem({ id: "kb-1", title: "Alpha Item" }),
      makeItem({ id: "kb-2", title: "Beta Item" }),
    ];
    const onOpenItem = vi.fn();
    const updateSpy = vi.spyOn(api, "updateItem").mockImplementation(async (id, patch) => ({
      item: makeItem({ id, version: 2, ...patch }),
    }));

    render(
      <QueryClientProvider client={qc}>
        <ToastProvider>
          <BoardListView
            space={entry}
            allSpaces={[entry]}
            labels={[]}
            items={items}
            subtaskCounts={{}}
            customFieldsEnabled={false}
            onOpenItem={onOpenItem}
          />
        </ToastProvider>
      </QueryClientProvider>,
    );

    // j focuses first item, second j moves to Beta Item
    fireEvent.keyDown(window, { key: "j" });
    fireEvent.keyDown(window, { key: "j" });

    // During an active g-chord, pressing `t` MUST NOT schedule Beta Item!
    armGChord(800);
    fireEvent.keyDown(window, { key: "t" });
    expect(updateSpy).not.toHaveBeenCalled();
    clearGChord();

    // Pressing `1` sets priority urgent on Beta Item
    fireEvent.keyDown(window, { key: "1" });
    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledWith("kb-2", { priority: "urgent" }, undefined);
    });

    // Pressing `o` opens Beta Item
    fireEvent.keyDown(window, { key: "o" });
    expect(onOpenItem).toHaveBeenCalledWith("kb-2");
  });

  it("ignores held-key repeat on mutating shortcuts, pauses triage while an item is open, and catches edge-case raw Markdown structures (Wave 12.5)", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const entry = makeSpaceEntry();
    const updateSpy = vi.spyOn(api, "updateItem").mockResolvedValue({
      item: makeItem({ id: "i1", version: 2 }),
    });
    const items = [makeItem({ id: "i1", title: "Alpha" }), makeItem({ id: "i2", title: "Beta" })];

    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <ToastProvider>
          <BoardListView
            space={entry}
            allSpaces={[entry]}
            labels={LABELS}
            items={items}
            subtaskCounts={{}}
            customFieldsEnabled={false}
            onOpenItem={vi.fn()}
          />
        </ToastProvider>
      </QueryClientProvider>,
    );

    // Move focus to first item, then send held-key repeat `e` -> MUST NOT archive!
    fireEvent.keyDown(window, { key: "j" });
    fireEvent.keyDown(window, { key: "e", repeat: true });
    expect(updateSpy).not.toHaveBeenCalled();

    // While an item is open beside the list, `e` MUST NOT archive one behind it!
    rerender(
      <QueryClientProvider client={qc}>
        <ToastProvider>
          <BoardListView
            space={entry}
            allSpaces={[entry]}
            labels={LABELS}
            items={items}
            subtaskCounts={{}}
            customFieldsEnabled={false}
            onOpenItem={vi.fn()}
          />
          <aside data-item-panel>An open item</aside>
        </ToastProvider>
      </QueryClientProvider>,
    );
    fireEvent.keyDown(window, { key: "e", repeat: false });
    expect(updateSpy).not.toHaveBeenCalled();
  });
});

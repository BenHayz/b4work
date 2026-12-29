import type { AgentBatchSummary, EventLogEntry } from "@b4work/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BulkChangeList, useBulkChanges } from "../history/BulkChanges.tsx";
import { api } from "../lib/api.ts";
import { ToastProvider } from "../lib/toast.tsx";
import { useUndoLast } from "../lib/useUndoLast.ts";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => <a href="/activity">{children}</a>,
}));

const makeEvent = (overrides: Partial<EventLogEntry> = {}): EventLogEntry => ({
  id: "ev-1",
  seq: 10,
  batchId: "batch-1",
  actorType: "agent",
  actorId: "codex",
  threadId: null,
  action: "item.updated",
  entityType: "item",
  entityId: "item-1",
  summary: 'Updated "Task 1"',
  patchBefore: null,
  patchAfter: null,
  undoesSeq: null,
  isUndone: false,
  undoable: true,
  schemaVersion: 1,
  createdAt: new Date(2026, 11, 26, 9, 0).toISOString(),
  ...overrides,
});

function BulkHarness(props: {
  onOpenItem?: (itemId: string) => void;
  onOpenPage?: (pageId: string, spaceId?: string | null) => void;
}) {
  const found = useBulkChanges();
  return (
    <BulkChangeList
      found={found}
      empty="Nothing yet."
      onOpenItem={props.onOpenItem}
      onOpenPage={props.onOpenPage}
    />
  );
}

function UndoLastHarness(props: {
  onNavigate?: (path: string) => void;
  onOpenItem?: (itemId: string) => void;
}) {
  const { undo } = useUndoLast({ recentEvents: [] }, props);
  return (
    <button type="button" onClick={undo}>
      Trigger ⌘Z
    </button>
  );
}

function renderWithProviders(ui: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>{ui}</ToastProvider>
    </QueryClientProvider>,
  );
}

describe("Partial batch undo UI (#260) and non-undoable ⌘Z toast (#201)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("shows Undo 24 of 25, kept item link, and Delete it too button for user-edited creations", async () => {
    const batch: AgentBatchSummary = {
      batchId: "agent-batch-25",
      actorType: "agent",
      actorId: "codex",
      threadId: null,
      eventCount: 25,
      undoableCount: 25,
      redoableCount: 0,
      isFullyUndone: false,
      summary: 'Archived "Task 1" (+24 more)',
      firstCreatedAt: new Date(2026, 11, 26, 9, 0).toISOString(),
      lastCreatedAt: new Date(2026, 11, 26, 9, 0).toISOString(),
      events: [makeEvent()],
      undoPreview: {
        batchId: "agent-batch-25",
        totalCount: 25,
        undoableCount: 24,
        alreadyRevertedCount: 0,
        skipped: [
          {
            id: "cellar-id",
            entityType: "item",
            title: "Clean the cellar",
            reason: "You have changed “Clean the cellar” since, so it stays as it is",
          },
        ],
        keptCreated: [
          {
            id: "shelf-id",
            entityType: "item",
            title: "Shelf plan",
            reason: "“Shelf plan” stays, because you have written on it",
          },
        ],
      },
    };

    vi.spyOn(api, "listBatches").mockResolvedValue({ batches: [batch] });
    const undoBatch = vi.spyOn(api, "undoBatch").mockResolvedValue({
      events: [makeEvent({ batchId: "undo-b1" })],
      undoBatchId: "undo-b1",
      totalCount: 25,
      undoneCount: 24,
      undoableCount: 24,
      alreadyRevertedCount: 0,
      skipped: batch.undoPreview?.skipped ?? [],
      keptCreated: batch.undoPreview?.keptCreated ?? [],
    });
    const onOpenItem = vi.fn();

    renderWithProviders(<BulkHarness onOpenItem={onOpenItem} />);

    // Preview line, accurate button label, kept item link, and Delete it too button
    await screen.findByText("Will undo 24 of 25.");
    const undoBtn = screen.getByRole("button", { name: /^Undo 24 of 25:/ });
    expect(undoBtn.textContent).toContain("Undo 24 of 25");

    // Clicking the named kept item opens it
    fireEvent.click(screen.getByRole("button", { name: "“Clean the cellar”" }));
    expect(onOpenItem).toHaveBeenCalledWith("cellar-id");

    // Clicking Undo 24 of 25 calls undoBatch without forceDeleteIds
    fireEvent.click(undoBtn);
    await waitFor(() => expect(undoBatch).toHaveBeenCalledWith("agent-batch-25"));
    await screen.findByText(/Undid 24 of 25\./);

    // Clicking Delete it too on the preview calls undoBatch WITH forceDeleteIds: ["shelf-id"]
    const deleteTooButtons = screen.getAllByRole("button", { name: "Delete it too" });
    fireEvent.click(deleteTooButtons[0] as HTMLElement);
    await waitFor(() =>
      expect(undoBatch).toHaveBeenCalledWith("agent-batch-25", { forceDeleteIds: ["shelf-id"] }),
    );
  });

  it("stops ⌘Z on a non-undoable action with a link button, Undo earlier change button, and Enter continuation", async () => {
    const undoLatest = vi
      .spyOn(api, "undoLatest")
      .mockResolvedValueOnce({
        result: {
          status: "not_undoable",
          kind: "not_undoable",
          targetKey: "event:ev-routine",
          eventId: "ev-routine",
          action: "routine.updated",
          eventSummary: 'Turned on "Weekly review page"',
          summary: "“Turned on Weekly review page” can’t be undone with ⌘Z",
          linkPath: "/settings/general",
          linkLabel: "Open Settings",
          batchId: null,
          undoBatchId: null,
          undoEventId: null,
          events: [],
        },
      })
      .mockResolvedValueOnce({
        result: {
          status: "undone",
          kind: "event",
          targetKey: "event:ev-older",
          summary: 'Updated "Pay the rent"',
          batchId: null,
          undoBatchId: null,
          undoEventId: "undo-older",
          events: [makeEvent({ id: "undo-older", summary: 'Undid: Updated "Pay the rent"' })],
        },
      });
    const onNavigate = vi.fn();

    renderWithProviders(<UndoLastHarness onNavigate={onNavigate} />);

    // First ⌘Z stops on routine.updated and displays BOTH destination link & Undo earlier change
    fireEvent.click(screen.getByRole("button", { name: "Trigger ⌘Z" }));
    await screen.findByText(/“Turned on Weekly review page” can’t be undone with/);
    expect(screen.getByRole("button", { name: "Open Settings" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Undo earlier change" })).toBeTruthy();

    // Pressing Enter while the notice is visible advances via skipEventIds!
    (document.activeElement as HTMLElement | null)?.blur?.();
    fireEvent.keyDown(window, { key: "Enter" });
    await waitFor(() =>
      expect(undoLatest).toHaveBeenLastCalledWith({
        skipKeys: [],
        skipEventIds: ["ev-routine"],
      }),
    );
    await screen.findByText('Undid: Updated "Pay the rent"');

    // Also verify clicking the link button navigates to the destination route
    undoLatest.mockResolvedValueOnce({
      result: {
        status: "not_undoable",
        kind: "not_undoable",
        targetKey: "event:ev-order",
        eventId: "ev-order",
        action: "standing_order.created",
        eventSummary: 'Allowed without asking: "Auto-triage"',
        summary: "“Allowed without asking: Auto-triage” can’t be undone with ⌘Z",
        linkPath: "/agents",
        linkLabel: "Open Agents",
        batchId: null,
        undoBatchId: null,
        undoEventId: null,
        events: [],
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "Trigger ⌘Z" }));
    const openAgents = await screen.findByRole("button", { name: "Open Agents" });
    fireEvent.click(openAgents);
    expect(onNavigate).toHaveBeenCalledWith("/agents");
  });

  it("shows closing agent comments with their text under What agents did (#143)", async () => {
    const batch: AgentBatchSummary = {
      batchId: "agent-answer-batch",
      actorType: "agent",
      actorId: "claude-code",
      threadId: null,
      eventCount: 2,
      undoableCount: 2,
      redoableCount: 0,
      isFullyUndone: false,
      summary: 'Updated "What is still open?" (+1 more)',
      firstCreatedAt: new Date(2026, 11, 26, 9, 0).toISOString(),
      lastCreatedAt: new Date(2026, 11, 26, 9, 0).toISOString(),
      events: [makeEvent({ entityId: "q-1", summary: 'Updated "What is still open?"' })],
      comments: [
        {
          commentId: "c-1",
          itemId: "q-1",
          itemTitle: "What is still open for the school website?",
          body: "Still open:\n- Update the contact page\n- Add the spring calendar",
        },
      ],
    };

    vi.spyOn(api, "listBatches").mockResolvedValue({ batches: [batch] });
    const onOpenItem = vi.fn();
    renderWithProviders(<BulkHarness onOpenItem={onOpenItem} />);

    // Full comment text is visible without expanding "Show the changes"
    await screen.findByText("Update the contact page");
    expect(screen.getByText("Add the spring calendar")).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: "What is still open for the school website?" }),
    );
    expect(onOpenItem).toHaveBeenCalledWith("q-1");
  });

  it("records targetKey in skipKeys when Cmd+Z returns a zero-undone keptCreated batch so a second Cmd+Z advances instead of looping", async () => {
    const undoLatest = vi
      .spyOn(api, "undoLatest")
      .mockResolvedValueOnce({
        result: {
          status: "undone",
          kind: "batch",
          targetKey: "batch:b-kept",
          summary: 'Added "Shelf plan"',
          batchId: "b-kept",
          undoBatchId: null,
          undoEventId: null,
          events: [],
          totalCount: 1,
          undoneCount: 0,
          alreadyRevertedCount: 0,
          skipped: [],
          keptCreated: [
            {
              id: "shelf-id",
              entityType: "item",
              title: "Shelf plan",
              reason: "“Shelf plan” stays, because you have written on it",
            },
          ],
        },
      })
      .mockResolvedValueOnce({
        result: {
          status: "undone",
          kind: "event",
          targetKey: "event:ev-earlier",
          summary: 'Updated "Earlier task"',
          batchId: null,
          undoBatchId: null,
          undoEventId: "undo-earlier",
          events: [makeEvent({ id: "undo-earlier", summary: 'Undid: Updated "Earlier task"' })],
        },
      });

    renderWithProviders(<UndoLastHarness />);

    // First Cmd+Z shows the keptCreated notice with "Delete it too"
    fireEvent.click(screen.getByRole("button", { name: "Trigger ⌘Z" }));
    await screen.findByText(/“Shelf plan” stays, because you have written on it/);
    expect(screen.getByRole("button", { name: "Delete it too" })).toBeTruthy();

    // Second Cmd+Z passes skipKeys: ["batch:b-kept"] and cleanly advances to the earlier change!
    fireEvent.click(screen.getByRole("button", { name: "Trigger ⌘Z" }));
    await waitFor(() =>
      expect(undoLatest).toHaveBeenLastCalledWith({
        skipKeys: ["batch:b-kept"],
        skipEventIds: [],
      }),
    );
    await screen.findByText('Undid: Updated "Earlier task"');
  });

  it("calls redoUndoBatch from the Redo toast button when a standalone undo minted an undoBatchId", async () => {
    vi.spyOn(api, "undoLatest").mockResolvedValueOnce({
      result: {
        status: "undone",
        kind: "batch",
        targetKey: "event:ev-label",
        summary: 'Created label "Urgent"',
        batchId: null,
        undoBatchId: "undo-batch-minted",
        undoEventId: null,
        events: [makeEvent({ id: "ev-undo-label", batchId: "undo-batch-minted" })],
      },
    });
    const redoUndoBatch = vi
      .spyOn(api, "redoUndoBatch")
      .mockResolvedValue({ events: [makeEvent({ id: "ev-redo-label" })] });

    renderWithProviders(<UndoLastHarness />);

    fireEvent.click(screen.getByRole("button", { name: "Trigger ⌘Z" }));
    const redoBtn = await screen.findByRole("button", { name: "Redo" });
    fireEvent.click(redoBtn);
    await waitFor(() => expect(redoUndoBatch).toHaveBeenCalledWith("undo-batch-minted"));
  });
});

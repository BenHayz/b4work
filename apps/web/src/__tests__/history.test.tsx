import type {
  AgentBatchSummary,
  BatchEventEntry,
  EventLogEntry,
  HistoryEntry,
  TrashEntry,
} from "@b4work/contracts";
import { resolveEffectiveModules } from "@b4work/modules";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BulkChangeList, useBulkChanges } from "../history/BulkChanges.tsx";
import { HistoryView } from "../history/HistoryView.tsx";
import { AGENTS_LAST_VISIT_STORAGE_KEY, useAgentsLastVisit } from "../lib/agentVisit.ts";
import { api } from "../lib/api.ts";
import { ToastProvider } from "../lib/toast.tsx";

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    children,
    to,
    search,
  }: {
    children: ReactNode;
    to?: string;
    search?: Record<string, unknown> | ((prev: Record<string, unknown>) => Record<string, unknown>);
  }) => {
    const resolvedSearch = typeof search === "function" ? search({}) : search;
    const qs = new URLSearchParams();
    if (resolvedSearch) {
      for (const [k, v] of Object.entries(resolvedSearch)) {
        if (v !== undefined && v !== null) qs.set(k, String(v));
      }
    }
    const href = `${to ?? "/activity"}${qs.size > 0 ? `?${qs.toString()}` : ""}`;
    return <a href={href}>{children}</a>;
  },
}));

const entry = (overrides: Partial<HistoryEntry> = {}): HistoryEntry => ({
  id: "change",
  seq: 100,
  batchId: null,
  actorType: "user",
  actorId: "local",
  threadId: null,
  action: "item.updated",
  entityType: "item",
  entityId: "wood",
  summary: 'Updated "Buy wood"',
  undoesSeq: null,
  isUndone: false,
  undoable: true,
  schemaVersion: 1,
  createdAt: new Date(2026, 11, 22, 9, 30).toISOString(),
  changes: [],
  ...overrides,
});

const event = (overrides: Partial<EventLogEntry> = {}): EventLogEntry => {
  const { changes: _changes, ...rest } = entry();
  return { ...rest, patchBefore: null, patchAfter: null, ...overrides };
};

function showHistory(section?: string, opts?: { threadId?: string; batchId?: string }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const modules = resolveEffectiveModules([
    {
      moduleId: "habits",
      spaceId: null,
      globalMode: "disabled",
      spaceEnabled: null,
      settings: {},
      updatedAt: entry().createdAt,
    },
  ]);
  render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <HistoryView
          modules={modules}
          section={section}
          threadId={opts?.threadId}
          batchId={opts?.batchId}
        />
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe("History", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("says day by day what changed and who did it, and undoes a change", async () => {
    vi.spyOn(api, "listHistory").mockResolvedValue({
      entries: [
        entry({
          changes: [
            { field: "priority", label: "Priority", before: "low", after: "high" },
            { field: "scheduledFor", label: "Scheduled", before: "2026-12-24", after: null },
          ],
        }),
        entry({
          id: "by-agent",
          actorType: "agent",
          actorId: "claude-code",
          summary: 'Created task "Buy nails"',
          createdAt: new Date(2026, 11, 21, 16).toISOString(),
          isUndone: true,
          undoable: false,
        }),
      ],
    });
    const undone = event({ id: "undo", summary: 'Undid: Updated "Buy wood"' });
    const undo = vi.spyOn(api, "undoEvent").mockResolvedValue({ event: undone, keptCount: 0 });
    showHistory();

    const wood = (await screen.findByText('Updated "Buy wood"')).closest("li");
    expect(wood?.textContent).toContain("Priority: low → high");
    expect(wood?.textContent).toContain("Scheduled: Thu, Dec 24 → none");
    expect(wood?.textContent).toMatch(/You · 0?9:30/);
    const nails = screen.getByText('Created task "Buy nails"').closest("li");
    expect(nails?.textContent).toContain("Undone");
    expect(nails?.textContent).toContain("Claude Code");
    expect(screen.getAllByRole("heading", { level: 2 }).map((day) => day.textContent)).toEqual([
      "Today",
      "Yesterday",
    ]);

    fireEvent.click(screen.getByRole("button", { name: 'Undo: Updated "Buy wood"' }));
    await screen.findByText('Undid: Updated "Buy wood"');
    fireEvent.click(screen.getByRole("button", { name: "Redo" }));
    await waitFor(() => expect(undo.mock.calls).toEqual([["change"], ["undo"]]));
  });

  it("says when something that belongs to an undone change stays as it is", async () => {
    const summary = 'Deleted the label "outside"';
    vi.spyOn(api, "listHistory").mockResolvedValue({ entries: [entry({ summary })] });
    const undone = event({ id: "undo", summary: `Undid: ${summary}` });
    const undo = vi.spyOn(api, "undoEvent").mockResolvedValue({ event: undone, keptCount: 1 });
    showHistory();

    fireEvent.click(await screen.findByRole("button", { name: `Undo: ${summary}` }));
    await screen.findByText(
      `Undid: ${summary}. 1 other thing changed again since then, and stays that way.`,
    );
    undo.mockResolvedValue({ event: undone, keptCount: 3 });
    fireEvent.click(screen.getByRole("button", { name: `Undo: ${summary}` }));
    await screen.findByText(
      `Undid: ${summary}. 3 other things changed again since then, and stay that way.`,
    );
  });

  it("finds older changes, and only those of one kind or with some words", async () => {
    const fullPage = Array.from({ length: 50 }, (_, index) =>
      entry({ id: `e${index}`, seq: 100 - index, summary: `Change ${100 - index}` }),
    );
    const list = vi
      .spyOn(api, "listHistory")
      .mockImplementation(async ({ beforeSeq } = {}) =>
        beforeSeq === undefined
          ? { entries: fullPage }
          : { entries: [entry({ id: "oldest", seq: 50, summary: "The first change" })] },
      );
    showHistory();

    fireEvent.click(await screen.findByRole("button", { name: "Show older changes" }));
    await screen.findByText("The first change");
    expect(screen.getByText("Change 100")).toBeTruthy();
    expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ beforeSeq: 51 }));
    expect(screen.queryByRole("button", { name: "Show older changes" })).toBeNull();

    const kinds = screen.getByLabelText<HTMLSelectElement>("What was changed");
    const names = Array.from(kinds.options, (option) => option.textContent);
    expect(names).toContain("Pages");
    expect(names, "a module that is off").not.toContain("Habits");
    fireEvent.change(kinds, { target: { value: "page" } });
    fireEvent.click(screen.getByRole("radio", { name: "Agents" }));
    fireEvent.change(screen.getByLabelText("Search changes"), { target: { value: " shed " } });
    await waitFor(() =>
      expect(list).toHaveBeenLastCalledWith(
        expect.objectContaining({ entityType: "page", actorType: "agent", q: "shed" }),
      ),
    );
  });

  it("undoes and redoes changes made in one go", async () => {
    const batch: AgentBatchSummary = {
      batchId: "import",
      actorType: "user",
      actorId: "local",
      threadId: null,
      eventCount: 3,
      undoableCount: 3,
      redoableCount: 0,
      isFullyUndone: false,
      summary: 'Created task "One" (+2 more)',
      firstCreatedAt: entry().createdAt,
      lastCreatedAt: entry().createdAt,
      events: ["One", "Two", "Three"].map((title) =>
        event({ id: title, summary: `Created task "${title}"` }),
      ),
    };
    vi.spyOn(api, "listBatches").mockResolvedValue({ batches: [batch] });
    const undo = vi.spyOn(api, "undoBatch").mockResolvedValue({
      events: [event({ batchId: "undo-1" }), event(), event()],
    });
    const redo = vi.spyOn(api, "redoUndoBatch").mockResolvedValue({ events: [] });
    showHistory("bulk");

    await screen.findByText('Created task "One" (+2 more)');
    expect(screen.queryByText('Created task "Three"')).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show the changes" }));
    expect(screen.getByText('Created task "Three"')).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^Undo all/ }));
    await screen.findByText("Undid 3 changes");
    expect(undo).toHaveBeenCalledWith("import");
    fireEvent.click(screen.getByRole("button", { name: "Redo" }));
    await waitFor(() => expect(redo).toHaveBeenCalledWith("undo-1"));
  });

  it("restores what was deleted, but needs its Space first", async () => {
    const deleted = (overrides: Partial<TrashEntry>): TrashEntry => ({
      entityType: "item",
      id: "wood",
      title: "Buy wood",
      spaceId: "garden",
      spaceName: "Garden",
      spaceColor: null,
      parentSpaceDeleted: false,
      deletedAt: entry().createdAt,
      meta: null,
      ...overrides,
    });
    const list = vi.spyOn(api, "listTrash").mockResolvedValue({
      entries: [
        deleted({}),
        deleted({ id: "old", title: "Old plan", entityType: "page", parentSpaceDeleted: true }),
      ],
    });
    const restore = vi.spyOn(api, "restoreTrash").mockResolvedValue({
      restored: { entityType: "item", id: "wood", title: "Buy wood", warnings: [] },
    });
    const undo = vi.spyOn(api, "undoBatch").mockResolvedValue({ events: [] });
    showHistory("trash");

    const trash = within(await screen.findByRole("list", { name: "Trash" }));
    expect(trash.getByText("Old plan").closest("li")?.textContent).toContain(
      "Restore its Space first",
    );
    expect(trash.queryByRole("button", { name: 'Restore "Old plan"' })).toBeNull();
    fireEvent.click(trash.getByRole("button", { name: 'Restore "Buy wood"' }));
    await screen.findByText('Restored "Buy wood"');
    const [what, options] = restore.mock.lastCall ?? [];
    expect(what).toEqual({ entityType: "item", id: "wood" });
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(undo).toHaveBeenCalledWith(options?.batchId));

    const kinds = screen.getByLabelText<HTMLSelectElement>("What was deleted");
    expect(Array.from(kinds.options, (option) => option.textContent)).toEqual([
      "Everything",
      "Items",
      "Pages",
      "Lists & Projects",
      "Cycles",
      "Spaces",
    ]);
    fireEvent.change(screen.getByLabelText("Search the trash"), { target: { value: "wood" } });
    await waitFor(() =>
      expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ q: "wood" })),
    );
  });

  it("shows subtask parent info in Trash, offers restoring both, and displays all plain-language warnings", async () => {
    const subtaskEntry: TrashEntry = {
      entityType: "item",
      id: "sub-1",
      title: "Buy candles",
      spaceId: "garden",
      spaceName: "Garden",
      spaceColor: null,
      parentSpaceDeleted: false,
      parentId: "par-1",
      parentTitle: "Plan the party",
      parentDeleted: true,
      deletedAt: entry().createdAt,
      meta: "task",
    };
    vi.spyOn(api, "listTrash").mockResolvedValue({ entries: [subtaskEntry] });
    const restore = vi.spyOn(api, "restoreTrash").mockResolvedValue({
      restored: {
        entityType: "item",
        id: "sub-1",
        title: "Buy candles",
        warnings: [
          'It was a subtask of "Plan the party", which is in the trash. It\'s an item of its own now.',
          'The label "urgent" is gone.',
        ],
      },
    });
    showHistory("trash");

    const trash = within(await screen.findByRole("list", { name: "Trash" }));
    expect(trash.getByText("Buy candles").closest("li")?.textContent).toContain(
      'Subtask of "Plan the party" in Garden',
    );

    // Clicking Restore on a subtask whose parent is also in Trash opens the choice dialog
    fireEvent.click(trash.getByRole("button", { name: 'Restore "Buy candles"' }));
    const dialog = within(screen.getByRole("dialog", { name: 'Restore "Buy candles"?' }));
    fireEvent.click(dialog.getByRole("button", { name: "Restore on its own" }));

    // Both warnings are shown cleanly
    await screen.findByText(
      'Restored "Buy candles". It was a subtask of "Plan the party", which is in the trash. It\'s an item of its own now. The label "urgent" is gone.',
    );
    expect(restore).toHaveBeenCalledWith(
      { entityType: "item", id: "sub-1" },
      expect.objectContaining({ batchId: expect.any(String) }),
    );

    // Choosing "Restore both" passes includeParent: true and reports restored subtasks
    restore.mockResolvedValueOnce({
      restored: {
        entityType: "item",
        id: "par-1",
        title: "Plan the party",
        restoredSubtaskCount: 2,
        warnings: [],
      },
    });
    fireEvent.click(trash.getByRole("button", { name: 'Restore "Buy candles"' }));
    const dialog2 = within(screen.getByRole("dialog", { name: 'Restore "Buy candles"?' }));
    fireEvent.click(dialog2.getByRole("button", { name: "Restore both" }));
    await screen.findByText('Restored "Plan the party" and 2 subtasks');
    expect(restore).toHaveBeenLastCalledWith(
      { entityType: "item", id: "sub-1", includeParent: true },
      expect.objectContaining({ batchId: expect.any(String) }),
    );
  });

  it("permanently deletes an item from Trash after confirmation, shows backup notice, and deletes earlier local backups", async () => {
    const deletedEntry: TrashEntry = {
      entityType: "item",
      id: "door-1",
      title: "Door code",
      spaceId: "garden",
      spaceName: "Garden",
      spaceColor: null,
      parentSpaceDeleted: false,
      deletedAt: entry().createdAt,
      meta: "task",
    };
    vi.spyOn(api, "listTrash").mockResolvedValue({ entries: [deletedEntry] });
    const purge = vi.spyOn(api, "purgeTrash").mockResolvedValue({
      purged: {
        entityType: "item",
        id: "door-1",
        title: "Door code",
        deletedFiles: [],
        localBackups: [
          {
            filename: "b4work-2026-12-21-090000.sqlite",
            sizeBytes: 4096,
            createdAt: "2026-12-21T09:00:00.000Z",
          },
          {
            filename: "b4work-2026-12-22-090000.sqlite",
            sizeBytes: 4096,
            createdAt: "2026-12-22T09:00:00.000Z",
          },
        ],
        offsiteBackupDir: "/Users/alex/CloudBackups/b4work",
      },
    });
    const deleteOlder = vi.spyOn(api, "deleteOlderBackups").mockResolvedValue({
      deletedFilenames: ["b4work-2026-12-21-090000.sqlite", "b4work-2026-12-22-090000.sqlite"],
      deletedCount: 2,
      freshBackup: {
        filename: "b4work-2026-12-22-093500.sqlite",
        sizeBytes: 4096,
        createdAt: "2026-12-22T09:35:00.000Z",
      },
      remainingBackups: [
        {
          filename: "b4work-2026-12-22-093500.sqlite",
          sizeBytes: 4096,
          createdAt: "2026-12-22T09:35:00.000Z",
        },
      ],
    });
    showHistory("trash");

    const trash = within(await screen.findByRole("list", { name: "Trash" }));
    fireEvent.click(trash.getByRole("button", { name: 'Delete "Door code" for good' }));

    const confirmDialog = within(
      screen.getByRole("dialog", { name: 'Delete "Door code" for good?' }),
    );
    expect(confirmDialog.getByText(/can't be undone/i)).toBeTruthy();
    fireEvent.click(confirmDialog.getByRole("button", { name: "Delete for good" }));

    await waitFor(() => expect(purge).toHaveBeenCalledWith({ entityType: "item", id: "door-1" }));

    const notice = await screen.findByRole("status");
    expect(notice.textContent).toContain('Deleted "Door code" for good.');
    expect(notice.textContent).toContain("2 earlier backups on this computer still have it.");
    expect(notice.textContent).toContain(
      "Copies in /Users/alex/CloudBackups/b4work aren't deleted by B4Work",
    );

    fireEvent.click(within(notice).getByRole("button", { name: "Delete earlier local backups" }));
    const backupDialog = within(
      screen.getByRole("dialog", { name: "Delete earlier local backups?" }),
    );
    fireEvent.click(backupDialog.getByRole("button", { name: "Delete earlier local backups" }));

    await waitFor(() =>
      expect(deleteOlder).toHaveBeenCalledWith({
        filenames: ["b4work-2026-12-21-090000.sqlite", "b4work-2026-12-22-090000.sqlite"],
        createFreshBackup: true,
      }),
    );
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toContain(
        "Deleted 2 earlier local backups and saved a fresh clean backup.",
      ),
    );
  });

  it("removes details from a history entry after confirmation and shows redacted entries without Undo", async () => {
    const notesEntry = entry({
      id: "ev-notes",
      summary: 'Updated "Server setup"',
      changes: [
        {
          field: "description",
          label: "Notes",
          before: "The login is admin / plum-tart-4821",
          after: "The login is in the safe.",
        },
      ],
      hasDetails: true,
    });
    const redactedEntry = entry({
      id: "ev-already",
      seq: 99,
      summary: "Notes changed",
      changes: [],
      undoable: false,
      redacted: true,
      hasDetails: false,
    });
    vi.spyOn(api, "listHistory").mockResolvedValue({ entries: [notesEntry, redactedEntry] });
    const redact = vi.spyOn(api, "redactEvent").mockResolvedValue({
      event: event({
        id: "ev-notes",
        summary: "Notes changed",
        undoable: false,
        redacted: true,
      }),
      deletedFiles: [],
      localBackups: [
        {
          filename: "b4work-2026-12-22-090000.sqlite",
          sizeBytes: 4096,
          createdAt: "2026-12-22T09:00:00.000Z",
        },
      ],
      offsiteBackupDir: null,
    });
    showHistory();

    // Redacted entry renders quiet label and has neither Undo nor Remove details buttons
    const redactedLi = (await screen.findByText("Notes changed")).closest("li");
    expect(redactedLi?.textContent).toContain("Notes changed(removed from history)");
    expect(within(redactedLi as HTMLElement).queryByRole("button")).toBeNull();

    // Active entry can be redacted with confirmation
    fireEvent.click(
      screen.getByRole("button", { name: 'Remove details from history: Updated "Server setup"' }),
    );
    const dialog = within(screen.getByRole("dialog", { name: "Remove details from history?" }));
    expect(dialog.getByText(/Notes changed/i)).toBeTruthy();
    fireEvent.click(dialog.getByRole("button", { name: "Remove details from history" }));

    await waitFor(() => expect(redact).toHaveBeenCalledWith("ev-notes"));
    const notice = await screen.findByRole("status");
    expect(notice.textContent).toContain("1 earlier backup on this computer still has it.");
  });

  it("shows single-change details inline with Undo (not Undo all), per-change Undo/Redo, 21st+ changes, page clicks, chat History link, and New since last visit (#144)", async () => {
    window.localStorage.clear();
    const makeBatchEvent = (overrides: Partial<BatchEventEntry> = {}): BatchEventEntry => ({
      ...event(),
      actorType: "agent",
      actorId: "claude-code",
      threadId: "chat-99",
      changes: [],
      ...overrides,
    });

    const singleBatch: AgentBatchSummary = {
      batchId: "b-single",
      actorType: "agent",
      actorId: "claude-code",
      threadId: "chat-single",
      eventCount: 1,
      undoableCount: 1,
      redoableCount: 0,
      isFullyUndone: false,
      summary: 'Archived "Winter newsletter"',
      firstCreatedAt: "2026-12-29T02:10:00.000Z",
      lastCreatedAt: "2026-12-29T02:10:00.000Z",
      events: [
        makeBatchEvent({
          id: "ev-single",
          entityId: "mail-1",
          summary: 'Archived "Winter newsletter"',
          changes: [{ field: "archivedAt", label: "State", before: "Active", after: "Archived" }],
        }),
      ],
    };

    const manyEvents: BatchEventEntry[] = [
      makeBatchEvent({
        id: "ev-1",
        entityId: "item-1",
        summary: 'Moved "Order bags" to Shop',
        changes: [
          { field: "spaceId", label: "Space", before: null, after: "Shop" },
          { field: "scheduledFor", label: "Scheduled", before: null, after: "2026-12-29" },
        ],
      }),
      makeBatchEvent({
        id: "ev-page",
        action: "page.created",
        entityType: "page",
        entityId: "page-shelf",
        spaceId: "shop-id",
        summary: 'Created page "Shelf plan"',
        changes: [],
      }),
      makeBatchEvent({
        id: "ev-undone",
        entityId: "item-undone",
        summary: 'Archived "Coffee machine"',
        isUndone: true,
        undoable: false,
        undoEventId: "ev-undo-coffee",
        changes: [{ field: "archivedAt", label: "State", before: "Active", after: "Archived" }],
      }),
      ...Array.from({ length: 20 }, (_, i) =>
        makeBatchEvent({
          id: `ev-extra-${i + 4}`,
          entityId: `item-extra-${i + 4}`,
          summary: `Changed "Item #${i + 4}"`,
          changes: [{ field: "priority", label: "Priority", before: "none", after: "low" }],
        }),
      ),
    ];

    const multiBatch: AgentBatchSummary = {
      batchId: "b-many",
      actorType: "agent",
      actorId: "claude-code",
      threadId: "chat-99",
      eventCount: manyEvents.length,
      undoableCount: manyEvents.length - 1,
      redoableCount: 1,
      isFullyUndone: false,
      summary: "Archived 1, added 1, changed 21",
      firstCreatedAt: "2026-12-28T15:00:00.000Z",
      lastCreatedAt: "2026-12-28T15:00:00.000Z",
      events: manyEvents,
    };

    vi.spyOn(api, "listBatches").mockResolvedValue({ batches: [singleBatch, multiBatch] });
    const undoEventSpy = vi.spyOn(api, "undoEvent").mockResolvedValue({
      event: event({ id: "u-1", summary: 'Undid: Moved "Order bags" to Shop' }),
      keptCount: 0,
    });
    const onOpenItem = vi.fn();
    const onOpenPage = vi.fn();

    // Previous visit was before the overnight batch (singleBatch) and after multiBatch
    window.localStorage.setItem(
      AGENTS_LAST_VISIT_STORAGE_KEY,
      JSON.stringify({ global: "2026-12-28T22:00:00.000Z" }),
    );

    function Harness() {
      const found = useBulkChanges({ actorType: "agent" });
      const lastVisit = useAgentsLastVisit({
        isLoaded: Boolean(found.data),
        latestAt: found.data?.batches[0]?.lastCreatedAt ?? null,
      });
      return (
        <BulkChangeList
          found={found}
          empty="Nothing yet."
          newSince={lastVisit}
          onOpenItem={onOpenItem}
          onOpenPage={onOpenPage}
        />
      );
    }

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <Harness />
        </ToastProvider>
      </QueryClientProvider>,
    );

    // 1. New-since-last-visit indicator marks only the overnight batch
    await screen.findByText("1 new since your last visit");
    expect(screen.getAllByText("New")).toHaveLength(1);

    // 2. Single-change row shows before/after details immediately and labels button "Undo" (not "Undo all")
    const singleRow = screen.getByText('Archived "Winter newsletter"').closest("li");
    expect(singleRow?.textContent).toContain("State: Active → Archived");
    expect(
      screen.getByRole("button", { name: 'Undo: Archived "Winter newsletter"' }).textContent,
    ).toBe("Undo");
    expect(
      screen.queryByRole("button", { name: 'Undo all: Archived "Winter newsletter"' }),
    ).toBeNull();

    // 3. History of this chat links carry the chat's threadId
    const chatLinks = screen.getAllByRole<HTMLAnchorElement>("link", {
      name: "History of this chat",
    });
    expect(chatLinks.map((a) => a.getAttribute("href"))).toEqual([
      "/activity?thread=chat-single",
      "/activity?thread=chat-99",
    ]);

    // 4. Multi-change row keeps details unmounted until expanded, then shows FieldChanges, clickable pages, per-change Undo/Redo, and 21st+ reveal
    expect(screen.queryByText('Moved "Order bags" to Shop')).toBeNull();
    fireEvent.click(screen.getByText("Show the changes"));
    const orderRow = screen.getByText('Moved "Order bags" to Shop').closest("li");
    expect(orderRow?.textContent).toContain("Space: Shop");
    expect(orderRow?.textContent).toContain("Scheduled: Tue, Dec 29");

    // Click page to open it with its Space ID
    fireEvent.click(screen.getByRole("button", { name: 'Created page "Shelf plan"' }));
    expect(onOpenPage).toHaveBeenCalledWith("page-shelf", "shop-id");

    // Click single-change Undo on just one change in the multi-change batch
    fireEvent.click(screen.getByRole("button", { name: 'Undo: Moved "Order bags" to Shop' }));
    await waitFor(() => expect(undoEventSpy).toHaveBeenCalledWith("ev-1"));

    // Already-undone change inside Show the changes offers single-change Redo
    fireEvent.click(screen.getByRole("button", { name: 'Redo: Archived "Coffee machine"' }));
    await waitFor(() => expect(undoEventSpy).toHaveBeenCalledWith("ev-undo-coffee"));

    // 21st+ changes are hidden behind a working button, then revealed
    expect(screen.queryByText('Changed "Item #23"')).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show all 23 changes" }));
    expect(screen.getByText('Changed "Item #23"')).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show fewer" }));
    expect(screen.queryByText('Changed "Item #23"')).toBeNull();

    // 5. After the visit watermark persists, returning on a later visit clears the "New" mark
    await waitFor(() => {
      const saved = JSON.parse(
        window.localStorage.getItem(AGENTS_LAST_VISIT_STORAGE_KEY) ?? "{}",
      ) as Record<string, string>;
      expect(saved.global && saved.global >= "2026-12-29T02:10:00.000Z").toBe(true);
    });
    view.unmount();

    const client2 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client2}>
        <ToastProvider>
          <Harness />
        </ToastProvider>
      </QueryClientProvider>,
    );
    await screen.findByText('Archived "Winter newsletter"');
    expect(screen.queryByText(/new since your last visit/)).toBeNull();
    expect(screen.queryByText("New")).toBeNull();
    window.localStorage.clear();
  });

  it("filters History to a single chat when opened with threadId and offers Show all history (#144)", async () => {
    const list = vi.spyOn(api, "listHistory").mockResolvedValue({
      entries: [
        entry({
          id: "chat-ev-1",
          actorType: "agent",
          actorId: "claude-code",
          threadId: "chat-99",
          summary: 'Finished "Count the stock"',
        }),
      ],
    });
    showHistory(undefined, { threadId: "chat-99" });

    await screen.findByText('Finished "Count the stock"');
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ threadId: "chat-99" }));
    expect(screen.getByText("Showing changes from this Claude Code chat.")).toBeTruthy();
    const clearLink = screen.getByRole<HTMLAnchorElement>("link", { name: "Show all history" });
    expect(clearLink.getAttribute("href")).toBe("/activity");
  });
});

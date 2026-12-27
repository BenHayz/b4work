import type { AgentBatchSummary, EventLogEntry, HistoryEntry, TrashEntry } from "@b4work/contracts";
import { resolveEffectiveModules } from "@b4work/modules";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HistoryView } from "../history/HistoryView.tsx";
import { api } from "../lib/api.ts";
import { ToastProvider } from "../lib/toast.tsx";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => <a href="/activity">{children}</a>,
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

function showHistory(section?: string) {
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
        <HistoryView modules={modules} section={section} />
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
});

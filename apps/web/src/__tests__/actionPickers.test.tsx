import type { Item, Label, SpaceItemTemplate } from "@b4work/contracts";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ItemFields } from "../item/ItemFields.tsx";
import type { Parts } from "../item/useParts.ts";
import { api } from "../lib/api.ts";
import { FIELD_GONE_QUIET_MS, resetShortcutStateForTests } from "../lib/shortcutState.ts";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import { useListKeyboardNav } from "../lib/useListKeyboardNav.ts";
import { AddItemForm } from "../modules/board/AddItemForm.tsx";
import IntakeView from "../modules/intake/IntakeView.tsx";
import { useWorkspaceShortcuts } from "../shell/KeyboardShortcuts.tsx";
import { UniversalBulkBar } from "../shell/UniversalBulkBar.tsx";
import { useModal } from "../ui/useModal.ts";
import {
  itemPage,
  makeBootstrap,
  makeItem,
  makeSpace,
  show,
  shownItems,
  TODAY,
} from "./fixtures.tsx";
import { showAt } from "./showAt.tsx";

/** Types one key at a time into whatever element currently has focus, mirroring a real keyboard. */
function typeKeys(text: string) {
  for (const ch of text) {
    const target = (document.activeElement as HTMLElement | null) ?? document.body;
    const allowed = fireEvent.keyDown(target, { key: ch });
    const active = document.activeElement;
    if (allowed && active instanceof HTMLInputElement) {
      fireEvent.change(active, { target: { value: active.value + ch } });
    }
  }
}

const NOOP_COMMANDS = {
  search: () => {},
  add: () => {},
  undo: () => {},
  redo: () => {},
  sidebar: () => {},
  help: () => {},
};

describe("searchable action pickers and disappearing-field shortcut guard (#214)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
    resetItemMutationStateForTests();
    resetShortcutStateForTests();
  });

  it("Intake 'Move to…' types 'bike shop two' without acting on 'b' or firing stray shortcuts, then focuses the next row", async () => {
    const personal = makeSpace("personal", "Personal");
    const inboxListId = personal.lists?.[0]?.id ?? "personal-inbox";
    let intakeItems: Item[] = [
      makeItem("Order brake pads", { spaceId: personal.space.id, listId: inboxListId }),
      makeItem("Stack", { spaceId: personal.space.id, listId: inboxListId }),
      makeItem("Sharpen", { spaceId: personal.space.id, listId: inboxListId }),
    ];

    const spaces = [
      personal,
      makeSpace("bike-1", "Bike shop"),
      makeSpace("bike-2", "Bike shop two"),
    ];
    const bootstrap = makeBootstrap({ spaces, inboxListId });
    const intakeModule = bootstrap.modules.find(({ manifest }) => manifest.id === "intake");
    if (!intakeModule) throw new Error("Intake module missing");
    const moduleState = intakeModule;

    vi.spyOn(api, "listItems").mockImplementation(async (params) =>
      itemPage(params?.intake ? intakeItems : []),
    );
    const updateItem = vi.spyOn(api, "updateItem").mockImplementation(async (id, patch) => {
      const current = intakeItems.find((item) => item.id === id) ?? makeItem(id);
      const { expectedVersion: _, ...change } = patch;
      const updated = { ...current, ...change, version: current.version + 1 } as Item;
      if (
        updated.spaceId !== personal.space.id ||
        updated.scheduledFor ||
        updated.archivedAt ||
        updated.completedAt
      ) {
        intakeItems = intakeItems.filter((item) => item.id !== id);
      }
      return { item: updated };
    });

    const onOpenItem = vi.fn();
    function IntakePage() {
      useWorkspaceShortcuts({ bootstrap, commands: NOOP_COMMANDS });
      return <IntakeView bootstrap={bootstrap} moduleState={moduleState} onOpenItem={onOpenItem} />;
    }

    const { history } = showAt("/intake", <IntakePage />);
    await screen.findByText("Order brake pads");

    // Even if another row had j/k cursor focus, typing into "Move to…" must never leak to it
    fireEvent.keyDown(window, { key: "j" });
    fireEvent.keyDown(window, { key: "j" });
    expect(
      document.querySelector('[data-kb-focused="true"]')?.getAttribute("data-kb-item-id"),
    ).toBe("Stack");

    const trigger = screen.getByRole("button", { name: 'Move "Order brake pads" to Space' });
    trigger.focus();

    // Closed ArrowDown opens the picker without acting
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(screen.getByRole("listbox", { name: 'Move "Order brake pads" to Space' })).toBeTruthy();
    expect(updateItem).not.toHaveBeenCalled();

    // Escape closes without acting and returns focus to trigger
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(updateItem).not.toHaveBeenCalled();

    // Now type "bike shop two" directly from the focused trigger (just like Issue #214)
    typeKeys("bike shop two");
    expect(updateItem).not.toHaveBeenCalled();
    expect(onOpenItem).not.toHaveBeenCalled();

    const listbox = screen.getByRole("listbox", { name: 'Move "Order brake pads" to Space' });
    const visibleOptions = within(listbox)
      .getAllByRole("option")
      .map((el) => el.textContent?.trim());
    expect(visibleOptions).toEqual(["Bike shop two"]);

    // Press Enter to confirm the move
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Enter" });
    await screen.findByText('Moved "Order brake pads" to Bike shop two');

    // ONLY "Order brake pads" changed, to "Bike shop two" — nothing archived, scheduled, or opened
    expect(updateItem).toHaveBeenCalledTimes(1);
    expect(updateItem).toHaveBeenCalledWith(
      "Order brake pads",
      { spaceId: "bike-2" },
      { batchId: expect.any(String) },
    );
    expect(onOpenItem).not.toHaveBeenCalled();
    expect(history.location.pathname).toBe("/intake");
    expect(shownItems()).toEqual(["Stack", "Sharpen"]);

    // Focus moved cleanly to the next remaining row ("Stack")
    await waitFor(() => {
      const focused = document.activeElement as HTMLElement | null;
      expect(focused?.closest("[data-kb-item-id]")?.getAttribute("data-kb-item-id")).toBe("Stack");
    });

    // Moving the last row ("Sharpen") hands focus to the previous remaining row ("Stack")
    const lastTrigger = screen.getByRole("button", { name: 'Move "Sharpen" to Space' });
    lastTrigger.focus();
    fireEvent.click(lastTrigger);
    typeKeys("bike shop two");
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Enter" });
    await waitFor(() => expect(shownItems()).toEqual(["Stack"]));
    await waitFor(() => {
      const focused = document.activeElement as HTMLElement | null;
      expect(focused?.closest("[data-kb-item-id]")?.getAttribute("data-kb-item-id")).toBe("Stack");
    });

    // Moving the final item hands focus to the Intake add input
    const finalTrigger = screen.getByRole("button", { name: 'Move "Stack" to Space' });
    finalTrigger.focus();
    fireEvent.click(finalTrigger);
    typeKeys("bike shop");
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Enter" });
    await waitFor(() => expect(shownItems()).toEqual([]));
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByLabelText("Add something to Intake"));
    });
  });

  it("UniversalBulkBar 'Move to…' and 'Status…' filter cleanly without triggering archive or G+R navigation", async () => {
    const workSpace = makeSpace("work", "Work");
    const spaces = [
      workSpace,
      makeSpace("bike-1", "Bike shop"),
      makeSpace("bike-2", "Bike shop two"),
    ];
    const bootstrap = makeBootstrap({ spaces });

    const items = [
      makeItem("First", { spaceId: "work", statusId: "todo" }),
      makeItem("Second", { spaceId: "work", statusId: "todo" }),
      makeItem("Stack", { spaceId: "work", statusId: "todo" }),
    ];

    const bulkUpdate = vi
      .spyOn(api, "bulkUpdateItems")
      .mockResolvedValue({ batchId: "batch-1", updatedCount: 2 });
    const onArchive = vi.fn();
    const onScheduleToday = vi.fn();
    const onOpen = vi.fn();

    function BulkHarness() {
      const [selected, setSelected] = useState<Item[]>(items.slice(0, 2));
      useWorkspaceShortcuts({ bootstrap, commands: NOOP_COMMANDS });
      useListKeyboardNav({
        items,
        onOpen,
        onArchive,
        onScheduleToday,
      });
      return (
        <div>
          <button type="button" onClick={() => setSelected(items.slice(0, 2))}>
            Select two
          </button>
          <UniversalBulkBar
            selectedItems={selected}
            spaces={spaces}
            contextSpace={workSpace}
            onClear={() => setSelected([])}
          />
        </div>
      );
    }

    const { history } = showAt("/s/work", <BulkHarness />);
    await screen.findByText("2 selected");

    // Arm list cursor on "Stack" so any leaked 'e'/'t'/'o' would hit it
    fireEvent.keyDown(window, { key: "j" });
    fireEvent.keyDown(window, { key: "j" });
    fireEvent.keyDown(window, { key: "j" });

    // 1. Type "bike shop two" in "Bulk move to space"
    const moveTrigger = screen.getByRole("button", { name: "Bulk move to space" });
    moveTrigger.focus();
    typeKeys("bike shop two");
    expect(bulkUpdate).not.toHaveBeenCalled();

    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Enter" });
    await waitFor(() => expect(bulkUpdate).toHaveBeenCalledTimes(1));
    expect(bulkUpdate).toHaveBeenLastCalledWith(
      { ids: ["First", "Second"], patch: { spaceId: "bike-2" }, spaceId: "work" },
      { batchId: expect.any(String) },
    );
    expect(onArchive).not.toHaveBeenCalled();
    expect(onScheduleToday).not.toHaveBeenCalled();
    expect(onOpen).not.toHaveBeenCalled();
    expect(history.location.pathname).toBe("/s/work");

    // 2. Re-select and type "in progress" (which contains 'g' and 'r'!) in "Bulk set status"
    fireEvent.click(screen.getByRole("button", { name: "Select two" }));
    await screen.findByText("2 selected");
    const statusTrigger = screen.getByRole("button", { name: "Bulk set status" });
    statusTrigger.focus();
    typeKeys("in progress");
    expect(bulkUpdate).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Enter" });
    await waitFor(() => expect(bulkUpdate).toHaveBeenCalledTimes(2));
    expect(bulkUpdate).toHaveBeenLastCalledWith(
      { ids: ["First", "Second"], patch: { statusId: "doing" }, spaceId: "work" },
      { batchId: expect.any(String) },
    );
    expect(onArchive).not.toHaveBeenCalled();
    expect(onScheduleToday).not.toHaveBeenCalled();
    // Typing "in progress" must NEVER fire G+R weekly review navigation
    expect(history.location.pathname).toBe("/s/work");
  });

  it("AddItemForm 'From template…' never creates an item while typing until Enter or click", async () => {
    const entry = makeSpace("work", "Work");
    const templates: SpaceItemTemplate[] = [
      {
        id: "tpl-bug",
        name: "Bug report",
        title: "Fix bug",
        description: "",
        priority: "medium",
        labelIds: [],
        subtasks: ["Reproduce"],
      },
      {
        id: "tpl-bug-triage",
        name: "Bug triage",
        title: "Triage bug",
        description: "",
        priority: "high",
        labelIds: [],
        subtasks: ["Verify", "Assign"],
      },
    ];
    const runTemplate = vi.spyOn(api, "runItemTemplate").mockResolvedValue({
      item: makeItem("Triage bug", { spaceId: "work" }),
      batchId: "batch-tpl",
      subtasks: [],
      skippedLabelIds: [],
    });
    const createItem = vi.spyOn(api, "createItem").mockResolvedValue({
      item: makeItem("Should not run"),
    });

    show(<AddItemForm entry={entry} labels={[]} templates={templates} agentsEnabled={false} />);

    const trigger = screen.getByRole("button", { name: "Create from template" });
    trigger.focus();

    // Typing "bug triage" filters without creating "Bug report" on 'b'
    typeKeys("bug triage");
    expect(runTemplate).not.toHaveBeenCalled();
    expect(createItem).not.toHaveBeenCalled();

    const listbox = screen.getByRole("listbox", { name: "Create from template" });
    expect(
      within(listbox)
        .getAllByRole("option")
        .map((el) => el.textContent?.trim()),
    ).toEqual(["Bug triage (2)"]);

    // Escape cancels without running any template
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Escape" });
    expect(runTemplate).not.toHaveBeenCalled();

    // Re-open, type "bug triage", and press Enter to run ONLY that template
    trigger.focus();
    typeKeys("bug triage");
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Enter" });
    await waitFor(() => expect(runTemplate).toHaveBeenCalledTimes(1));
    expect(runTemplate).toHaveBeenCalledWith({
      spaceId: "work",
      templateId: "tpl-bug-triage",
    });
    expect(createItem).not.toHaveBeenCalled();
  });

  it("AddItemForm 'From template…' parses typed quick-capture tokens and merges them onto the template (#105)", async () => {
    const entry = makeSpace("events", "Events");
    const labels: Label[] = [
      {
        id: "lbl-venue",
        spaceId: "events",
        name: "venue",
        color: "#0ea5e9",
        deletedAt: null,
        createdAt: "2026-12-20T09:00:00.000Z",
        updatedAt: "2026-12-20T09:00:00.000Z",
      },
      {
        id: "lbl-vip",
        spaceId: null,
        name: "vip",
        color: "#f59e0b",
        deletedAt: null,
        createdAt: "2026-12-20T09:00:00.000Z",
        updatedAt: "2026-12-20T09:00:00.000Z",
      },
    ];
    const templates: SpaceItemTemplate[] = [
      {
        id: "tpl-couple",
        name: "New couple",
        title: "New couple intake",
        description: "Onboarding checklist",
        priority: "medium",
        labelIds: ["lbl-venue"],
        subtasks: ["Send welcome packet", "Schedule tasting", "Confirm contract"],
      },
    ];

    const createdItems: Item[] = [];
    const runTemplate = vi.spyOn(api, "runItemTemplate").mockImplementation(async (input) => {
      const tpl = templates.find((t) => t.id === input.templateId) ?? templates[0];
      const mergedLabelIds = Array.from(
        new Set([...(tpl?.labelIds ?? []), ...(input.labelIds ?? [])]),
      );
      const item = makeItem(input.title ?? tpl?.title ?? "Untitled", {
        spaceId: input.spaceId,
        priority: input.priority && input.priority !== "none" ? input.priority : tpl?.priority,
        dueAt: input.dueAt ?? null,
        scheduledFor: input.scheduledFor ?? null,
        estimatedMinutes: input.estimatedMinutes ?? null,
        daySlot: input.daySlot ?? null,
        waitingOn: input.waitingOn ?? null,
        waitingNote: input.waitingNote ?? null,
        labelIds: mergedLabelIds,
        meta: {
          ...(input.meta ?? {}),
          ...(input.startTime ? { startTime: input.startTime } : {}),
          templateId: input.templateId,
          templateName: tpl?.name ?? "",
        },
      });
      createdItems.push(item);
      return {
        item,
        subtasks: (tpl?.subtasks ?? []).map((title) =>
          makeItem(title, { spaceId: input.spaceId, parentId: item.id }),
        ),
        batchId: `batch-${createdItems.length}`,
        skippedLabelIds: [],
      };
    });

    show(<AddItemForm entry={entry} labels={labels} templates={templates} agentsEnabled={false} />);

    const input = screen.getByLabelText("Add item to Events") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Smith wedding due:fri !high #vip" } });

    // Chips reflect the parsed fields while typing
    expect(screen.getByText("Priority: high")).toBeTruthy();
    expect(screen.getByText("#vip")).toBeTruthy();

    // Pick "New couple" from From template…
    fireEvent.click(screen.getByRole("button", { name: "Create from template" }));
    fireEvent.click(screen.getByRole("option", { name: "New couple (3)" }));

    await waitFor(() => expect(runTemplate).toHaveBeenCalledTimes(1));
    expect(runTemplate).toHaveBeenCalledWith({
      spaceId: "events",
      templateId: "tpl-couple",
      title: "Smith wedding",
      priority: "high",
      dueAt: "2026-12-25T23:59:59.000Z",
      labelIds: ["lbl-vip"],
    });
    expect(createdItems[0]).toMatchObject({
      title: "Smith wedding",
      priority: "high",
      dueAt: "2026-12-25T23:59:59.000Z",
      labelIds: ["lbl-venue", "lbl-vip"],
    });
    await waitFor(() => expect(input.value).toBe(""));

    // Metadata-only input preserves the template's title while still applying parsed due date and label
    fireEvent.change(input, { target: { value: "due:fri #vip" } });
    fireEvent.click(screen.getByRole("button", { name: "Create from template" }));
    fireEvent.click(screen.getByRole("option", { name: "New couple (3)" }));

    await waitFor(() => expect(runTemplate).toHaveBeenCalledTimes(2));
    expect(runTemplate).toHaveBeenLastCalledWith({
      spaceId: "events",
      templateId: "tpl-couple",
      dueAt: "2026-12-25T23:59:59.000Z",
      labelIds: ["lbl-vip"],
    });
    expect(createdItems[1]).toMatchObject({
      title: "New couple intake",
      priority: "medium",
      dueAt: "2026-12-25T23:59:59.000Z",
      labelIds: ["lbl-venue", "lbl-vip"],
    });
    await waitFor(() => expect(input.value).toBe(""));

    // Rich quick-capture tokens (schedule, clock time, estimate, daySlot, waitingOn/Note, link, label)
    fireEvent.change(input, {
      target: {
        value:
          "Taylor wedding tomorrow 14:30 ~1h @afternoon waiting for Pat https://example.com/venue #vip",
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create from template" }));
    fireEvent.click(screen.getByRole("option", { name: "New couple (3)" }));

    await waitFor(() => expect(runTemplate).toHaveBeenCalledTimes(3));
    expect(runTemplate).toHaveBeenLastCalledWith({
      spaceId: "events",
      templateId: "tpl-couple",
      title: "Taylor wedding",
      scheduledFor: "2026-12-23",
      startTime: "14:30",
      estimatedMinutes: 60,
      daySlot: "afternoon",
      waitingOn: "other",
      waitingNote: "Pat",
      labelIds: ["lbl-vip"],
      meta: {
        links: [
          expect.objectContaining({
            url: "https://example.com/venue",
            kind: "url",
          }),
        ],
      },
    });
  });

  it("ItemFields Space picker waits for Enter and never moves an item twice on 'bike shop two'", async () => {
    const spaces = [makeSpace("bike-1", "Bike shop"), makeSpace("bike-2", "Bike shop two")];
    const bootstrap = makeBootstrap({ spaces });
    const item = makeItem("Truing stand", { spaceId: "bike-1" });
    const moveToSpace = vi.fn();
    const parts: Parts = {
      has: () => false,
      isNew: () => false,
      add: () => {},
    };

    show(
      <ItemFields
        item={item}
        bootstrap={bootstrap}
        place={{
          entry: null,
          hasAgents: false,
          hasPages: false,
          hasToday: true,
          lists: [],
          cycles: [],
          branch: null,
        }}
        actions={
          { todayKey: TODAY, moveToSpace } as unknown as Parameters<typeof ItemFields>[0]["actions"]
        }
        save={async () => {}}
        parts={parts}
        onReply={() => {}}
      />,
    );

    const trigger = screen.getByLabelText("Space");
    trigger.focus();
    typeKeys("bike shop two");
    expect(moveToSpace).not.toHaveBeenCalled();

    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Enter" });
    expect(moveToSpace).toHaveBeenCalledTimes(1);
    expect(moveToSpace).toHaveBeenCalledWith(item, spaces[1]?.space, null);
  });

  it("suppresses plain shortcuts after a focused field disappears until a quiet second passes, while leaving normal shortcuts immediate", async () => {
    vi.useFakeTimers();

    const bootstrap = makeBootstrap({ spaces: [makeSpace("work", "Work")] });
    const items = [makeItem("Alpha"), makeItem("Beta")];
    const onArchive = vi.fn();
    const onToggleDone = vi.fn();
    const onScheduleToday = vi.fn();
    const onSearch = vi.fn();
    const onAdd = vi.fn();
    let hideInput: (() => void) | null = null;
    let hideSelect: (() => void) | null = null;
    let toggleModal: (() => void) | null = null;

    function ModalWithInput({ onClose }: { onClose: () => void }) {
      const { ref, onClose: onDialogClose } = useModal(onClose);
      return (
        <dialog ref={ref} onClose={onDialogClose}>
          <input aria-label="Modal search" />
        </dialog>
      );
    }

    function GuardHarness() {
      const [showInput, setShowInput] = useState(true);
      const [showSelect, setShowSelect] = useState(true);
      const [showModal, setShowModal] = useState(false);
      hideInput = () => setShowInput(false);
      hideSelect = () => setShowSelect(false);
      toggleModal = () => setShowModal((open) => !open);
      useWorkspaceShortcuts({
        bootstrap,
        commands: { ...NOOP_COMMANDS, search: onSearch, add: onAdd },
      });
      useListKeyboardNav({
        items,
        onOpen: () => {},
        onArchive,
        onToggleDone,
        onScheduleToday,
      });
      return (
        <div>
          <input aria-label="Permanent field" />
          {showInput && <input aria-label="Vanishing field" />}
          {showSelect && (
            <select aria-label="Vanishing select">
              <option value="a">Alpha</option>
            </select>
          )}
          {showModal && <ModalWithInput onClose={() => setShowModal(false)} />}
        </div>
      );
    }

    const { history } = showAt("/intake", <GuardHarness />);
    await act(async () => {
      await Promise.resolve();
    });

    // Deliberate shortcut works immediately when no field disappeared
    fireEvent.keyDown(window, { key: "j" });
    fireEvent.keyDown(window, { key: "c" });
    expect(onAdd).toHaveBeenCalledTimes(1);

    // Normal blur of a field that stays in the DOM does NOT delay shortcuts
    const permanent = screen.getByLabelText("Permanent field");
    permanent.focus();
    fireEvent.keyDown(permanent, { key: "a" });
    permanent.blur();
    fireEvent.keyDown(window, { key: "c" });
    expect(onAdd).toHaveBeenCalledTimes(2);

    // Focus the vanishing input, type a letter, and unmount it while focused
    const vanishing = screen.getByLabelText("Vanishing field");
    vanishing.focus();
    fireEvent.keyDown(vanishing, { key: "b" });
    act(() => {
      hideInput?.();
    });
    expect(screen.queryByLabelText("Vanishing field")).toBeNull();

    // Leftover plain keystrokes immediately after disappearance must NOT fire e/x/t/g+r/c
    fireEvent.keyDown(window, { key: "e" });
    fireEvent.keyDown(window, { key: "x" });
    fireEvent.keyDown(window, { key: "t" });
    fireEvent.keyDown(window, { key: "g" });
    fireEvent.keyDown(window, { key: "r" });
    fireEvent.keyDown(window, { key: "c" });
    expect(onArchive).not.toHaveBeenCalled();
    expect(onToggleDone).not.toHaveBeenCalled();
    expect(onScheduleToday).not.toHaveBeenCalled();
    expect(onAdd).toHaveBeenCalledTimes(2);
    expect(history.location.pathname).toBe("/intake");

    // Each arriving plain key resets the quiet window (500ms + 600ms > 1000ms total, still quiet-blocked!)
    vi.advanceTimersByTime(500);
    fireEvent.keyDown(window, { key: "e" });
    expect(onArchive).not.toHaveBeenCalled();

    vi.advanceTimersByTime(600);
    fireEvent.keyDown(window, { key: "x" });
    expect(onToggleDone).not.toHaveBeenCalled();

    // Modifier shortcuts (Ctrl+K / Cmd+K) STILL work immediately during the quiet window
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    expect(onSearch).toHaveBeenCalledTimes(1);

    // Once a full quiet second passes without keys, workspace shortcuts work again immediately,
    // while list actions still wait until the list cursor moves once (J/K) after typing in a field
    vi.advanceTimersByTime(FIELD_GONE_QUIET_MS + 1);
    fireEvent.keyDown(window, { key: "c" });
    expect(onAdd).toHaveBeenCalledTimes(3);
    fireEvent.keyDown(window, { key: "e" });
    expect(onArchive).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "k" });
    fireEvent.keyDown(window, { key: "e" });
    expect(onArchive).toHaveBeenCalledTimes(1);
    expect(onArchive).toHaveBeenCalledWith(items[0]);

    // Same guard protects against a focused <select> disappearing mid-typeahead
    const vanishingSelect = screen.getByLabelText("Vanishing select");
    vanishingSelect.focus();
    fireEvent.keyDown(vanishingSelect, { key: "a" });
    act(() => {
      hideSelect?.();
    });
    fireEvent.keyDown(window, { key: "e" });
    fireEvent.keyDown(window, { key: "t" });
    expect(onArchive).toHaveBeenCalledTimes(1);
    expect(onScheduleToday).not.toHaveBeenCalled();

    vi.advanceTimersByTime(FIELD_GONE_QUIET_MS + 1);
    fireEvent.keyDown(window, { key: "t" });
    expect(onScheduleToday).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "k" });
    fireEvent.keyDown(window, { key: "t" });
    expect(onScheduleToday).toHaveBeenCalledTimes(1);

    // Intentionally closing a modal with a focused input (e.g. toggling Search closed) must NOT
    // arm the disappearing-field cooldown
    act(() => {
      toggleModal?.();
    });
    const modalInput = screen.getByLabelText("Modal search");
    modalInput.focus();
    fireEvent.keyDown(modalInput, { key: "a" });
    act(() => {
      toggleModal?.();
    });
    fireEvent.keyDown(window, { key: "c" });
    expect(onAdd).toHaveBeenCalledTimes(4);
  });
});

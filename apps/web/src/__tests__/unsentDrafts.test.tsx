import type { SpaceItemTemplate } from "@b4work/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { type ReactElement, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { resetUnsentTextsCacheForTests, UNSENT_TEXTS_STORAGE_KEY } from "../lib/unsentTexts.ts";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import { CycleDialog } from "../modules/cycles/CycleDialog.tsx";
import { HabitDialog } from "../modules/habits/HabitDialog.tsx";
import { TemplateDialog } from "../space-settings/TemplateDialog.tsx";
import { makeSpace } from "./fixtures.tsx";
import { click, openPanel, textbox } from "./openPanel.tsx";
import { type RealServer, startServer } from "./realServer.ts";

/** Simulates a browser pressing Escape inside an open `<dialog>`. */
function pressDialogEscape(dialog: HTMLDialogElement, target: HTMLElement = dialog): void {
  const keydown = new KeyboardEvent("keydown", {
    key: "Escape",
    bubbles: true,
    cancelable: true,
  });
  act(() => {
    target.dispatchEvent(keydown);
  });
  if (keydown.defaultPrevented) return;
  const cancel = new Event("cancel", { cancelable: true });
  act(() => {
    dialog.dispatchEvent(cancel);
  });
  if (!cancel.defaultPrevented) {
    act(() => {
      dialog.close();
    });
  }
}

/** Dispatches `beforeunload` and returns whether anything asked to stay. */
function asksBeforeUnload(): boolean {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

function renderWithQuery(ui: ReactElement) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

describe("unsent Hand off and comment drafts (#194)", () => {
  let server: RealServer;
  const writeText = vi.fn(async (_text: string) => {});

  beforeEach(async () => {
    server = await startServer();
    writeText.mockReset();
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  });

  afterEach(async () => {
    cleanup();
    await server.stop();
    vi.restoreAllMocks();
    resetItemMutationStateForTests();
    resetUnsentTextsCacheForTests();
  });

  const addItem = async (title: string, more: Partial<Parameters<typeof api.createItem>[0]> = {}) =>
    (await api.createItem({ title, type: "task", ...more })).item;

  const handOffDialog = () =>
    screen.getByRole<HTMLDialogElement>("dialog", { name: "Hand off to an agent" });
  const instructionsField = () =>
    within(handOffDialog()).getByLabelText<HTMLTextAreaElement>(
      "What should it do, and when is it done?",
    );
  const agentField = () =>
    within(handOffDialog()).getByLabelText<HTMLInputElement>("Which agent? (optional)");

  it("keeps Hand off text across Escape and Cancel, isolates items, and clears on send or empty", async () => {
    const first = await addItem("Buy ovens", { agentRef: "codex" });
    const second = await addItem("Paint sign");

    await openPanel(first.id);
    click("Hand off");
    fireEvent.change(instructionsField(), {
      target: { value: "Compare three commercial deck ovens and list sizes." },
    });
    fireEvent.change(agentField(), { target: { value: "claude" } });

    // Escape closes Hand off immediately (so the user can check the item behind it) without losing text
    pressDialogEscape(handOffDialog(), instructionsField());
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(asksBeforeUnload()).toBe(false);

    // Reopening on the same item restores both instructions and edited agent field
    click("Hand off");
    expect(instructionsField().value).toBe("Compare three commercial deck ovens and list sizes.");
    expect(agentField().value).toBe("claude");

    // Cancel also preserves the draft
    fireEvent.click(within(handOffDialog()).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();

    // Switching to another item keeps drafts isolated
    cleanup();
    await openPanel(second.id);
    click("Hand off");
    expect(instructionsField().value).toBe("");
    expect(agentField().value).toBe("");
    fireEvent.change(instructionsField(), { target: { value: "Draft two logo colors." } });
    pressDialogEscape(handOffDialog(), instructionsField());

    // Returning to the first item restores its draft and sending clears only the first item
    cleanup();
    await openPanel(first.id);
    click("Hand off");
    expect(instructionsField().value).toBe("Compare three commercial deck ovens and list sizes.");
    expect(agentField().value).toBe("claude");
    fireEvent.click(within(handOffDialog()).getByRole("button", { name: "Hand off" }));
    await screen.findByText('Handed "Buy ovens" to an agent, and copied the prompt');
    expect(screen.queryByRole("dialog")).toBeNull();

    // Reopening Hand off on the first item starts fresh now that it was sent
    click("Hand off");
    expect(instructionsField().value).toBe("");
    expect(agentField().value).toBe("claude");
    fireEvent.click(within(handOffDialog()).getByRole("button", { name: "Cancel" }));

    // The second item still keeps its draft until explicitly emptied
    cleanup();
    await openPanel(second.id);
    click("Hand off");
    expect(instructionsField().value).toBe("Draft two logo colors.");
    fireEvent.change(instructionsField(), { target: { value: "" } });
    expect(window.localStorage.getItem(UNSENT_TEXTS_STORAGE_KEY)).toBeNull();
  });

  it("persists unsent comments and Hand off drafts across a simulated reload and removes them when sent", async () => {
    const item = await addItem("Buy ovens");
    await openPanel(item.id);

    fireEvent.change(textbox("Write a comment"), {
      target: { value: "Check the doorway width first." },
    });
    click("Hand off");
    fireEvent.change(instructionsField(), {
      target: { value: "Find two ovens that fit through a 34-inch door." },
    });
    pressDialogEscape(handOffDialog(), instructionsField());

    const storedBeforeReload = window.localStorage.getItem(UNSENT_TEXTS_STORAGE_KEY);
    expect(storedBeforeReload).not.toBeNull();
    expect(storedBeforeReload).toContain("Check the doorway width first.");
    expect(storedBeforeReload).toContain("Find two ovens that fit through a 34-inch door.");

    // Simulate a full page reload / app restart: unmount and drop in-memory cache while localStorage stays
    cleanup();
    resetUnsentTextsCacheForTests();

    await openPanel(item.id);
    expect(textbox("Write a comment").value).toBe("Check the doorway width first.");
    click("Hand off");
    expect(instructionsField().value).toBe("Find two ovens that fit through a 34-inch door.");
    pressDialogEscape(handOffDialog(), instructionsField());

    // Sending the comment removes only the comment from localStorage
    click("Comment");
    await screen.findByText("Check the doorway width first.");
    expect(textbox("Write a comment").value).toBe("");
    const afterComment = JSON.parse(window.localStorage.getItem(UNSENT_TEXTS_STORAGE_KEY) ?? "{}");
    expect(afterComment.comments).toBeUndefined();
    expect(afterComment.handoffs?.[item.id]?.instructions).toBe(
      "Find two ovens that fit through a 34-inch door.",
    );

    // Sending Hand off prunes localStorage completely
    click("Hand off");
    fireEvent.click(within(handOffDialog()).getByRole("button", { name: "Hand off" }));
    await screen.findByText('Handed "Buy ovens" to an agent, and copied the prompt');
    expect(window.localStorage.getItem(UNSENT_TEXTS_STORAGE_KEY)).toBeNull();
  });

  it("warns on beforeunload when browser storage cannot save unsent text, and recovers from corrupt storage", async () => {
    window.localStorage.setItem(UNSENT_TEXTS_STORAGE_KEY, "{not-valid-json");
    resetUnsentTextsCacheForTests();

    const item = await addItem("Buy ovens");
    await openPanel(item.id);
    expect(textbox("Write a comment").value).toBe("");
    expect(asksBeforeUnload()).toBe(false);

    vi.spyOn(window.localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    });

    fireEvent.change(textbox("Write a comment"), {
      target: { value: "Do not drop this if storage is blocked." },
    });
    expect(textbox("Write a comment").value).toBe("Do not drop this if storage is blocked.");
    expect(asksBeforeUnload()).toBe(true);

    // Clearing the text stops blocking unload
    fireEvent.change(textbox("Write a comment"), { target: { value: "" } });
    expect(asksBeforeUnload()).toBe(false);

    // Also works for Hand off when storage throws
    click("Hand off");
    fireEvent.change(instructionsField(), { target: { value: "Keep this in memory." } });
    pressDialogEscape(handOffDialog(), instructionsField());
    expect(asksBeforeUnload()).toBe(true);
    click("Hand off");
    expect(instructionsField().value).toBe("Keep this in memory.");
    fireEvent.change(instructionsField(), { target: { value: "" } });
    expect(asksBeforeUnload()).toBe(false);
  });
});

describe("dirty multi-field dialog close confirmation and beforeunload (#194)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  function TemplateHarness(props: { template?: SpaceItemTemplate }) {
    const [open, setOpen] = useState(true);
    return open ? (
      <TemplateDialog
        spaceId="space-1"
        labels={[]}
        template={props.template}
        onClose={() => setOpen(false)}
      />
    ) : (
      <p>Closed</p>
    );
  }

  it("closes an empty or unchanged TemplateDialog immediately on Escape or Cancel", () => {
    renderWithQuery(<TemplateHarness />);
    expect(asksBeforeUnload()).toBe(false);

    pressDialogEscape(screen.getByRole<HTMLDialogElement>("dialog", { name: "New template" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    screen.getByText("Closed");
    expect(asksBeforeUnload()).toBe(false);

    cleanup();
    const existing: SpaceItemTemplate = {
      id: "tpl-1",
      name: "Release check",
      title: "Ship release",
      description: "Run checks first.",
      priority: "medium",
      labelIds: [],
      subtasks: ["Build", "Verify"],
    };
    renderWithQuery(<TemplateHarness template={existing} />);
    expect(asksBeforeUnload()).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    screen.getByText("Closed");
  });

  it("asks 'Close without saving?' on Escape and Cancel when TemplateDialog has edits, and warns on beforeunload", async () => {
    renderWithQuery(<TemplateHarness />);
    const dialog = screen.getByRole<HTMLDialogElement>("dialog", { name: "New template" });
    const titleInput = within(dialog).getByLabelText<HTMLInputElement>("Title of its items");
    const notes = within(dialog).getByLabelText<HTMLTextAreaElement>("Notes");
    const subtasks = within(dialog).getByLabelText<HTMLTextAreaElement>("Subtasks, one per line");

    fireEvent.change(titleInput, { target: { value: "Launch checklist" } });
    fireEvent.change(notes, { target: { value: "Verify backups before switching over." } });
    fireEvent.change(subtasks, { target: { value: "Take snapshot\nRun smoke test" } });

    // Dirty dialog blocks silent unload
    expect(asksBeforeUnload()).toBe(true);

    // Escape prompts inline instead of closing
    pressDialogEscape(dialog, notes);
    expect(screen.getByRole("dialog", { name: "New template" })).toBeTruthy();
    within(dialog).getByText("Close without saving?");
    const keepEditing = within(dialog).getByRole("button", { name: "Keep editing" });
    await waitFor(() => expect(document.activeElement).toBe(keepEditing));

    // Keep editing retains all typed text
    fireEvent.click(keepEditing);
    expect(within(dialog).queryByText("Close without saving?")).toBeNull();
    expect(titleInput.value).toBe("Launch checklist");
    expect(notes.value).toBe("Verify backups before switching over.");
    expect(subtasks.value).toBe("Take snapshot\nRun smoke test");

    // Native <dialog> cancel event is also intercepted
    const cancel = new Event("cancel", { cancelable: true });
    act(() => {
      dialog.dispatchEvent(cancel);
    });
    expect(cancel.defaultPrevented).toBe(true);
    within(dialog).getByText("Close without saving?");
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep editing" }));

    // Clicking Cancel also prompts, and Discard closes the dialog and clears beforeunload
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    within(dialog).getByText("Close without saving?");
    // Typing back into a field dismisses the close prompt so Submit is usable again
    fireEvent.change(notes, { target: { value: "Verify backups and migrations." } });
    expect(within(dialog).queryByText("Close without saving?")).toBeNull();
    expect(within(dialog).getByRole("button", { name: "Add template" })).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    within(dialog).getByText("Close without saving?");
    fireEvent.click(within(dialog).getByRole("button", { name: "Discard" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    screen.getByText("Closed");
    expect(asksBeforeUnload()).toBe(false);
  });

  it("closes immediately once edits in TemplateDialog are reverted back to initial", () => {
    renderWithQuery(<TemplateHarness />);
    const dialog = screen.getByRole<HTMLDialogElement>("dialog", { name: "New template" });
    const notes = within(dialog).getByLabelText<HTMLTextAreaElement>("Notes");

    fireEvent.change(notes, { target: { value: "Temporary text" } });
    expect(asksBeforeUnload()).toBe(true);

    fireEvent.change(notes, { target: { value: "" } });
    expect(asksBeforeUnload()).toBe(false);

    pressDialogEscape(dialog, notes);
    expect(screen.queryByRole("dialog")).toBeNull();
    screen.getByText("Closed");
  });

  it("protects dirty HabitDialog and CycleDialog on Escape, Cancel, and beforeunload", () => {
    function HabitHarness() {
      const [open, setOpen] = useState(true);
      const personal = makeSpace("personal", "Personal").space;
      return open ? (
        <HabitDialog
          start={{ title: "", targetPerWeek: 7, spaceId: personal.id, color: "#3b82f6" }}
          spaces={[personal]}
          onClose={() => setOpen(false)}
        />
      ) : (
        <p>Habit closed</p>
      );
    }

    renderWithQuery(<HabitHarness />);
    const habitDialog = screen.getByRole<HTMLDialogElement>("dialog", { name: "New habit" });
    expect(asksBeforeUnload()).toBe(false);
    fireEvent.change(within(habitDialog).getByLabelText("Name"), { target: { value: "Stretch" } });
    expect(asksBeforeUnload()).toBe(true);

    pressDialogEscape(habitDialog);
    within(habitDialog).getByText("Close without saving?");
    fireEvent.click(within(habitDialog).getByRole("button", { name: "Keep editing" }));
    expect(within(habitDialog).getByLabelText<HTMLInputElement>("Name").value).toBe("Stretch");

    fireEvent.click(within(habitDialog).getByRole("button", { name: "Cancel" }));
    fireEvent.click(within(habitDialog).getByRole("button", { name: "Discard" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    screen.getByText("Habit closed");
    expect(asksBeforeUnload()).toBe(false);

    cleanup();

    function CycleHarness() {
      const [open, setOpen] = useState(true);
      return open ? (
        <CycleDialog
          spaceId="space-1"
          start={{
            name: "Cycle 1",
            startDate: "2026-12-22",
            endDate: "2027-01-04",
            description: "",
          }}
          onSaved={() => {}}
          onClose={() => setOpen(false)}
        />
      ) : (
        <p>Cycle closed</p>
      );
    }

    renderWithQuery(<CycleHarness />);
    const cycleDialog = screen.getByRole<HTMLDialogElement>("dialog", { name: "New cycle" });
    expect(asksBeforeUnload()).toBe(false);
    fireEvent.change(within(cycleDialog).getByLabelText("What is it for? (optional)"), {
      target: { value: "Polish onboarding and fix top bugs." },
    });
    expect(asksBeforeUnload()).toBe(true);

    pressDialogEscape(cycleDialog);
    within(cycleDialog).getByText("Close without saving?");
    fireEvent.click(within(cycleDialog).getByRole("button", { name: "Discard" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    screen.getByText("Cycle closed");
    expect(asksBeforeUnload()).toBe(false);
  });
});

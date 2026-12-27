import { parseQuickCapture } from "@b4work/contracts/quickParse";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HandOffDialog } from "../item/HandOffDialog.tsx";
import { OpenItem } from "../item/OpenItem.tsx";
import { type ApiError, api } from "../lib/api.ts";
import { createQueryClient } from "../lib/queryClient.ts";
import { ToastProvider } from "../lib/toast.tsx";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import { useWriting } from "../lib/useWriting.ts";
import { describeValidationError } from "../lib/validationError.ts";
import { AddOnDay } from "../modules/calendar/AddOnDay.tsx";
import type { CalendarContext, Draft as CalendarDraft } from "../modules/calendar/context.ts";
import { CycleDialog } from "../modules/cycles/CycleDialog.tsx";
import { HabitDetails } from "../modules/habits/HabitDetails.tsx";
import { WeekNotes } from "../modules/review/WeekNotes.tsx";
import { RemoteUnlockScreen } from "../router.tsx";
import { FocusWindow } from "../shell/FocusWindow.tsx";
import { AgentsSection } from "../space-settings/AgentsSection.tsx";
import { GeneralSection } from "../space-settings/GeneralSection.tsx";
import { TemplateDialog } from "../space-settings/TemplateDialog.tsx";
import { AddFocusDialog } from "../ui/FocusDialogs.tsx";
import { SubtaskChecklist } from "../ui/SubtaskChecklist.tsx";
import { WriteForm } from "../ui/WriteForm.tsx";
import { makeBootstrap, makeFocusSession, makeItem, makeSpace, show, TODAY } from "./fixtures.tsx";
import { openFrame } from "./openFrame.tsx";
import { type RealServer, startServer } from "./realServer.ts";

function submitForm(field: HTMLInputElement | HTMLTextAreaElement) {
  if (!field.form) throw new Error("Expected field inside a form");
  fireEvent.submit(field.form);
}

describe("readable server validation messages (#116)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("turns Zod issues into plain-word field messages instead of 'Validation error'", () => {
    expect(
      describeValidationError("Validation error", [
        {
          code: "too_big",
          origin: "string",
          maximum: 240,
          path: ["title"],
          message: "Too big: expected string to have <=240 characters",
        },
      ]),
    ).toBe("A title can have up to 240 characters.");

    expect(
      describeValidationError("Validation error", [
        {
          code: "too_big",
          origin: "array",
          maximum: 20,
          path: ["settings", "savedViews"],
          message: "Too big: expected array to have <=20 items",
        },
      ]),
    ).toBe("A Space can have up to 20 views. Delete one first.");

    expect(
      describeValidationError("Validation error", [
        {
          code: "too_big",
          origin: "string",
          maximum: 4000,
          path: ["body"],
          message: "Too big: expected string to have <=4000 characters",
        },
      ]),
    ).toBe("A comment can have up to 4,000 characters.");

    expect(
      describeValidationError("Validation error", [
        {
          code: "too_big",
          origin: "string",
          maximum: 200,
          path: ["q"],
          message: "Too big: expected string to have <=200 characters",
        },
      ]),
    ).toBe("A search can have up to 200 characters.");

    // Also handles Zod v3-style `type` issues
    expect(
      describeValidationError("Validation error", [
        {
          code: "too_big",
          type: "string",
          maximum: 240,
          path: ["title"],
          message: "String must contain at most 240 character(s)",
        },
      ]),
    ).toBe("A title can have up to 240 characters.");
  });

  it("surfaces the plain-word issue message directly from apiFetch", async () => {
    vi.stubGlobal("fetch", async () =>
      Response.json(
        {
          error: "Validation error",
          code: "VALIDATION",
          issues: [
            {
              code: "too_big",
              origin: "string",
              maximum: 240,
              path: ["title"],
              message: "Too big: expected string to have <=240 characters",
            },
          ],
        },
        { status: 400 },
      ),
    );
    await expect(api.createItem({ title: "x".repeat(300) })).rejects.toMatchObject({
      name: "ApiError",
      status: 400,
      code: "VALIDATION",
      message: "A title can have up to 240 characters.",
    } satisfies Partial<ApiError>);
  });

  it("turns invalid enum, invalid type, and unrecognized key issues into plain words (#12)", () => {
    expect(
      describeValidationError("Validation error", [
        {
          code: "invalid_value",
          values: ["none", "low", "medium", "high", "urgent"],
          path: ["priority"],
          message: 'Invalid option: expected one of "none"|"low"|"medium"|"high"|"urgent"',
        },
      ]),
    ).toBe("Priority must be none, low, medium, high, or urgent.");

    expect(
      describeValidationError("Validation error", [
        {
          code: "invalid_type",
          expected: "string",
          received: "number",
          path: ["title"],
          message: "Invalid input: expected string, received number",
        },
      ]),
    ).toBe("A title must be text.");

    expect(
      describeValidationError("Validation error", [
        {
          code: "unrecognized_keys",
          keys: ["bogusField"],
          path: [],
          message: 'Unrecognized key: "bogusField"',
        },
      ]),
    ).toBe("Unknown field: bogusField.");
  });

  it("renders the token screen in plain words (Open B4Work, Token, Open, ~/.b4work/daemon.token)", () => {
    const client = createQueryClient();
    const { container } = render(
      <QueryClientProvider client={client}>
        <RemoteUnlockScreen onUnlocked={() => {}} />
      </QueryClientProvider>,
    );
    expect(screen.getByRole("heading", { name: "Open B4Work" })).toBeTruthy();
    expect(screen.getByLabelText("Token")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Open" })).toBeTruthy();
    expect(container.textContent).toContain("~/.b4work/daemon.token");
    expect(container.textContent).toContain("B4WORK_TOKEN");
    expect(container.textContent).not.toMatch(/Protected Daemon|Unlock B4Work|Unlock Workspace/i);
    expect(container.textContent).not.toMatch(/\bworkspace\b/i);
    cleanup();
  });
});

describe("long text fields warn instead of silently truncating (#116)", () => {
  let server: RealServer;

  beforeEach(async () => {
    server = await startServer();
    await api.completeOnboarding({ presetId: "life_os", seedStarterSpaces: false });
  });

  afterEach(async () => {
    cleanup();
    localStorage.clear();
    vi.restoreAllMocks();
    resetItemMutationStateForTests();
    await server.stop();
  });

  it("keeps full pasted text in WriteForm, warns inline, and refuses submit until trimmed", () => {
    const item = makeItem("Check quote");
    const onSend = vi.fn();
    function Harness() {
      const boxRef = { current: null as HTMLTextAreaElement | null };
      const writing = useWriting(item, { purpose: "note", boxRef });
      return (
        <WriteForm
          writing={writing}
          name="Write a comment"
          hint="Write a comment"
          className="bg-surface-base"
          onEscape={() => {}}
          onSend={() => {
            onSend();
            writing.comment();
          }}
        >
          <button type="submit" disabled={!writing.canSend}>
            Comment
          </button>
        </WriteForm>
      );
    }

    const client = createQueryClient();
    render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <Harness />
        </ToastProvider>
      </QueryClientProvider>,
    );

    const box = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Write a comment" });
    expect(box.hasAttribute("maxlength")).toBe(false);

    // Approaching limit shows quiet counter
    fireEvent.change(box, { target: { value: "a".repeat(3600) } });
    expect(screen.getByText("3,600 of 4,000")).toBeTruthy();

    // Exceeding limit keeps all 5,000 chars and blocks submit
    const longText = `${"a".repeat(4980)}THE END: 555-0100`;
    fireEvent.change(box, { target: { value: longText } });
    expect(box.value).toBe(longText);
    expect(screen.getByRole("alert").textContent).toBe(
      "A comment can have up to 4,000 characters (997 too many).",
    );
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Comment" }).disabled).toBe(true);
    fireEvent.keyDown(box, { key: "Enter", ctrlKey: true });
    expect(onSend).not.toHaveBeenCalled();
  });

  it("keeps full pasted instructions in HandOffDialog and refuses submit when too long", () => {
    const item = makeItem("Build table");
    show(
      <HandOffDialog
        item={item}
        startedStatus={null}
        saveText={async () => {}}
        describe={() => ""}
        onClose={() => {}}
      />,
    );

    const box = screen.getByLabelText<HTMLTextAreaElement>(/What should it do/);
    expect(box.hasAttribute("maxlength")).toBe(false);
    const longText = `${"b".repeat(4200)}END`;
    fireEvent.change(box, { target: { value: longText } });
    expect(box.value).toBe(longText);
    expect(screen.getByRole("alert").textContent).toBe(
      "Instructions can have up to 4,000 characters (203 too many).",
    );
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Hand off" }).disabled).toBe(true);
  });

  it("keeps full pasted notes in WeekNotes and disables saving when over 4,000 characters", () => {
    show(<WeekNotes week="this" from="2026-12-21" todayKey="2026-12-22" page={null} />);
    const box = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Notes about the week" });
    expect(box.hasAttribute("maxlength")).toBe(false);

    const longText = `${"c".repeat(4100)}END`;
    fireEvent.change(box, { target: { value: longText } });
    expect(box.value).toBe(longText);
    expect(screen.getByRole("alert").textContent).toBe(
      "Notes can have up to 4,000 characters (103 too many).",
    );
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Save and open the page" }).disabled,
    ).toBe(true);
  });

  it("keeps full pasted title in OpenItem, warns inline, and does not save while over 240 chars", async () => {
    const { item } = await api.createItem({ title: "Short title" });
    const detail = await api.getItem(item.id);
    const updateSpy = vi.spyOn(api, "updateItem");
    show(
      <OpenItem
        detail={detail}
        bootstrap={makeBootstrap()}
        onOpenItem={() => {}}
        onClose={() => {}}
      />,
    );

    const titleBox = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Item title" });
    expect(titleBox.hasAttribute("maxlength")).toBe(false);
    const longTitle = `${"d".repeat(290)}END`;
    fireEvent.change(titleBox, { target: { value: longTitle } });
    expect(titleBox.value).toBe(longTitle);
    expect(screen.getByRole("alert").textContent).toBe(
      "A title can have up to 240 characters (53 too many).",
    );

    fireEvent.blur(titleBox);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(updateSpy).not.toHaveBeenCalled();

    // Switching tabs / visibilitychange triggers saveAll() — over-long title must NOT be sent
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(updateSpy).not.toHaveBeenCalled();
    expect(screen.queryByText(/Not saved/)).toBeNull();
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
  });

  it("returns the plain-word 20-view limit message from the real server when saving a 21st Space view", async () => {
    const { space } = await api.createSpace({ name: "Projects", template: "project" });
    const twenty = Array.from({ length: 20 }, (_, i) => ({
      id: `v-${i + 1}`,
      name: `View ${i + 1}`,
      filterText: "",
      statusIds: [],
      priorities: [],
      waitingOn: [],
      labelIds: [],
      dueWindow: "any" as const,
      blockedState: "all" as const,
      showCompleted: true,
      sortKey: "status" as const,
      sortAsc: true,
    }));
    await api.updateSpace(space.id, { settings: { savedViews: twenty } });

    const twentyOne = [...twenty, { ...twenty[0], id: "v-21", name: "View 21" }];
    await expect(
      api.updateSpace(space.id, { settings: { savedViews: twentyOne } }),
    ).rejects.toMatchObject({
      name: "ApiError",
      status: 400,
      code: "VALIDATION",
      message: "A Space can have up to 20 views. Delete one first.",
      issues: [expect.objectContaining({ path: ["settings", "savedViews"] })],
    } satisfies Partial<ApiError>);
  });

  it("warns inline in SearchWindow when search or add text exceeds limits without cutting or showing a server error", async () => {
    await openFrame("/today");
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    const searchInput = await screen.findByRole<HTMLInputElement>("combobox", { name: "Search" });
    expect(searchInput.hasAttribute("maxlength")).toBe(false);

    const searchSpy = vi.spyOn(api, "search");
    const longQuery = "w".repeat(260);
    fireEvent.change(searchInput, { target: { value: longQuery } });
    expect(searchInput.value).toBe(longQuery);
    expect(screen.getByRole("alert").textContent).toBe(
      "A search can have up to 200 characters (60 too many).",
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 160));
    });
    expect(screen.queryByText("The search doesn't work right now.")).toBeNull();
    expect(searchSpy).not.toHaveBeenCalled();

    // Switch to Add mode and paste an over-long item title
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.keyDown(document.body, { key: "c" });
    const addInput = await screen.findByRole<HTMLInputElement>("combobox", { name: "Add an item" });
    const longTitle = "t".repeat(280);
    fireEvent.change(addInput, { target: { value: longTitle } });
    expect(addInput.value).toBe(longTitle);
    expect(screen.getByRole("alert").textContent).toBe(
      "A title can have up to 240 characters (40 too many).",
    );
    const createSpy = vi.spyOn(api, "createItem");
    fireEvent.keyDown(addInput, { key: "Enter" });
    await waitFor(() => expect(createSpy).not.toHaveBeenCalled());
  });

  it("keeps full pasted instructions for agents, refuses to save over 4,000 chars, and saves once shortened (#156)", async () => {
    const { space } = await api.createSpace({ name: "Home", template: "project" });
    await api.updateSpace(space.id, { settings: { agentInstructions: "Keep tests green." } });
    const bootstrap = await api.getBootstrap(TODAY);
    const entry = bootstrap.spaces.find((s) => s.space.id === space.id);
    if (!entry) throw new Error("Space missing");

    const updateSpy = vi.spyOn(api, "updateSpace");
    show(<AgentsSection entry={entry} labels={bootstrap.labels} onDeleted={() => {}} />);

    const box = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Instructions for agents",
    });
    expect(box.hasAttribute("maxlength")).toBe(false);

    // Approaching 4,000 chars shows the quiet counter
    fireEvent.change(box, { target: { value: "a".repeat(3600) } });
    expect(screen.getByText("3,600 of 4,000")).toBeTruthy();

    // Pasting 7,802 chars preserves the very end, warns inline, and refuses to save on blur
    const ending = "THE END: never touch the live site.";
    const longText = `${"a".repeat(7802 - ending.length)}${ending}`;
    fireEvent.change(box, { target: { value: longText } });
    expect(box.value).toBe(longText);
    expect(box.value.endsWith(ending)).toBe(true);
    expect(screen.getByRole("alert").textContent).toBe(
      "Instructions for agents can have up to 4,000 characters (3,802 too many).",
    );

    fireEvent.blur(box);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(updateSpy).not.toHaveBeenCalled();
    expect(screen.queryByText(/Saved the instructions for agents/)).toBeNull();
    expect(box.value).toBe(longText);
    const stillSaved = (await api.getBootstrap(TODAY)).spaces.find((s) => s.space.id === space.id);
    expect(stillSaved?.space.settings.agentInstructions).toBe("Keep tests green.");

    // Shortening back within 4,000 chars clears the alert and saves automatically on blur
    const trimmed = `Short rules.\n${ending}`;
    fireEvent.change(box, { target: { value: trimmed } });
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.blur(box);
    await screen.findByText("Saved the instructions for agents in “Home”");
    expect(updateSpy).toHaveBeenCalledTimes(1);
    const afterSave = (await api.getBootstrap(TODAY)).spaces.find((s) => s.space.id === space.id);
    expect(afterSave?.space.settings.agentInstructions).toBe(trimmed);
  });

  it("warns inline and refuses to save over-long Space description while keeping name maxLength (#156)", async () => {
    const { space } = await api.createSpace({
      name: "Home",
      description: "Original description",
      template: "project",
    });
    const bootstrap = await api.getBootstrap(TODAY);
    const entry = bootstrap.spaces.find((s) => s.space.id === space.id);
    if (!entry) throw new Error("Space missing");

    const updateSpy = vi.spyOn(api, "updateSpace");
    show(<GeneralSection entry={entry} labels={bootstrap.labels} onDeleted={() => {}} />);

    // Short single-line Space name keeps hard maxLength
    const nameInput = screen.getByLabelText<HTMLInputElement>("Name");
    expect(nameInput.getAttribute("maxlength")).toBe("80");

    // Space description keeps full paste and refuses to save over 500 chars
    const descBox = screen.getByLabelText<HTMLTextAreaElement>("Description");
    expect(descBox.hasAttribute("maxlength")).toBe(false);
    const longDesc = `${"d".repeat(557)}END`;
    fireEvent.change(descBox, { target: { value: longDesc } });
    expect(descBox.value).toBe(longDesc);
    expect(screen.getByRole("alert").textContent).toBe(
      "A description can have up to 500 characters (60 too many).",
    );

    fireEvent.keyDown(descBox, { key: "Enter" });
    fireEvent.blur(descBox);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(updateSpy).not.toHaveBeenCalled();
    expect(screen.queryByText(/Changed the description/)).toBeNull();

    // Shortening within 500 chars saves automatically on blur
    fireEvent.change(descBox, { target: { value: "Updated description" } });
    fireEvent.blur(descBox);
    await screen.findByText("Changed the description of “Home”");
    const after = (await api.getBootstrap(TODAY)).spaces.find((s) => s.space.id === space.id);
    expect(after?.space.description).toBe("Updated description");
  });

  it("warns inline and refuses to save over-long 'What for' and 'Agent' fields on an item (#156)", async () => {
    const { item } = await api.createItem({
      title: "Fix porch light",
      waitingOn: "agent",
      waitingNote: "Old note",
      agentRef: "claude-code",
    });
    const detail = await api.getItem(item.id);
    const updateSpy = vi.spyOn(api, "updateItem");
    show(
      <OpenItem
        detail={detail}
        bootstrap={makeBootstrap()}
        onOpenItem={() => {}}
        onClose={() => {}}
      />,
    );

    const whatFor = screen.getByLabelText<HTMLTextAreaElement>("What for");
    expect(whatFor.hasAttribute("maxlength")).toBe(false);
    const longNote = `${"w".repeat(537)}END`;
    fireEvent.change(whatFor, { target: { value: longNote } });
    expect(whatFor.value).toBe(longNote);
    expect(screen.getByRole("alert").textContent).toBe(
      "This note can have up to 500 characters (40 too many).",
    );
    fireEvent.keyDown(whatFor, { key: "Enter" });
    fireEvent.blur(whatFor);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(updateSpy).not.toHaveBeenCalled();
    expect((await api.getItem(item.id)).item.waitingNote).toBe("Old note");

    // Trim "What for" back within limit -> saves automatically
    fireEvent.change(whatFor, { target: { value: "New note" } });
    fireEvent.blur(whatFor);
    await waitFor(() => expect(updateSpy).toHaveBeenCalledTimes(1));
    await waitFor(async () =>
      expect((await api.getItem(item.id)).item.waitingNote).toBe("New note"),
    );

    // "Agent" field
    updateSpy.mockClear();
    const agent = screen.getByLabelText<HTMLInputElement>("Agent");
    expect(agent.hasAttribute("maxlength")).toBe(false);
    const longAgent = `${"g".repeat(527)}END`;
    fireEvent.change(agent, { target: { value: longAgent } });
    expect(agent.value).toBe(longAgent);
    expect(screen.getByRole("alert").textContent).toBe(
      "The agent field can have up to 500 characters (30 too many).",
    );
    fireEvent.keyDown(agent, { key: "Enter" });
    fireEvent.blur(agent);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(updateSpy).not.toHaveBeenCalled();
    expect((await api.getItem(item.id)).item.agentRef).toBe("claude-code");

    // Trim "Agent" back within limit -> saves automatically
    fireEvent.change(agent, { target: { value: "codex" } });
    fireEvent.blur(agent);
    await waitFor(() => expect(updateSpy).toHaveBeenCalledTimes(1));
    await waitFor(async () => expect((await api.getItem(item.id)).item.agentRef).toBe("codex"));
  });

  it("keeps full pasted title in SubtaskChecklist, warns inline, and refuses submit over 240 chars (#156)", async () => {
    const { item } = await api.createItem({ title: "Repair gate" });
    const createSpy = vi.spyOn(api, "createItem");
    show(<SubtaskChecklist parentItem={item} onOpenItem={() => {}} />);

    const input = await screen.findByRole<HTMLInputElement>("textbox", {
      name: "Add subtask to Repair gate",
    });
    expect(input.hasAttribute("maxlength")).toBe(false);

    const longTitle = `${"s".repeat(277)}END`;
    fireEvent.change(input, { target: { value: longTitle } });
    expect(input.value).toBe(longTitle);
    expect(screen.getByRole("alert").textContent).toBe(
      "A title can have up to 240 characters (40 too many).",
    );
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Add" }).disabled).toBe(true);
    submitForm(input);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(createSpy).not.toHaveBeenCalled();
    expect(input.value).toBe(longTitle);

    // Shortening within 240 chars allows adding the subtask
    fireEvent.change(input, { target: { value: "Oil the hinges" } });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Add" }).disabled).toBe(false);
    submitForm(input);
    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1));
  });

  it("keeps full pasted text in calendar AddOnDay, checks parsed title against 240 chars, and refuses submit when over (#156)", async () => {
    const createSpy = vi.spyOn(api, "createItem");
    function Harness() {
      const [draft, setDraft] = useState<CalendarDraft | null>({ dateKey: TODAY, text: "" });
      const context = {
        todayKey: TODAY,
        index: { spaceById: new Map() },
        adding: {
          draft,
          setDraft,
          entry: null,
          read: (text: string) => parseQuickCapture(text, TODAY, [], []),
          shows: () => true,
        },
      } as unknown as CalendarContext;
      return <AddOnDay dateKey={TODAY} context={context} />;
    }

    show(<Harness />);
    const input = screen.getByRole<HTMLInputElement>("textbox", { name: "New item for today" });
    expect(input.hasAttribute("maxlength")).toBe(false);

    // Pastes > 1,000 chars without silent truncation and warns against the 240-char title limit
    const longTitle = `${"k".repeat(1193)}THE END`;
    fireEvent.change(input, { target: { value: longTitle } });
    expect(input.value).toBe(longTitle);
    expect(screen.getByRole("alert").textContent).toBe(
      "A title can have up to 240 characters (960 too many).",
    );
    submitForm(input);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(createSpy).not.toHaveBeenCalled();
    expect(input.value).toBe(longTitle);

    // Quick-capture metadata tokens do not count against the 240-char parsed title
    const withTokens = `${"m".repeat(230)} !high ~30m @morning`;
    fireEvent.change(input, { target: { value: withTokens } });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("230 of 240")).toBeTruthy();
    submitForm(input);
    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1));
  });

  it("keeps full pasted note in FocusWindow and AddFocusDialog and disables saving over 500 chars (#156)", async () => {
    const { item } = await api.createItem({ title: "Draft memo" });
    const completeSpy = vi.spyOn(api, "completeFocus");
    const session = makeFocusSession({ id: "focus-1", itemId: item.id });
    show(<FocusWindow session={session} onOpenItem={() => {}} onClose={() => {}} />);

    const completeButton = await screen.findByRole<HTMLButtonElement>("button", {
      name: "Save and complete item",
    });
    const windowNote = screen.getByLabelText<HTMLInputElement>(/What did you get done/);
    expect(windowNote.hasAttribute("maxlength")).toBe(false);
    const longNote = `${"f".repeat(547)}END`;
    fireEvent.change(windowNote, { target: { value: longNote } });
    expect(windowNote.value).toBe(longNote);
    expect(screen.getByRole("alert").textContent).toBe(
      "A note can have up to 500 characters (50 too many).",
    );
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Stop and save" }).disabled).toBe(
      true,
    );
    expect(completeButton.disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Discard" }).disabled).toBe(false);
    submitForm(windowNote);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(completeSpy).not.toHaveBeenCalled();

    // Shortening within 500 chars re-enables both save buttons
    fireEvent.change(windowNote, { target: { value: "f".repeat(450) } });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("450 of 500")).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Stop and save" }).disabled).toBe(
      false,
    );
    expect(completeButton.disabled).toBe(false);

    cleanup();

    const manualSpy = vi.spyOn(api, "logManualFocus");
    show(<AddFocusDialog spaces={[makeSpace("s1", "Home")]} dateKey={TODAY} onClose={() => {}} />);
    const dialogNote = screen.getByLabelText<HTMLInputElement>(/Note \(optional\)/);
    expect(dialogNote.hasAttribute("maxlength")).toBe(false);
    const overManual = `${"n".repeat(517)}END`;
    fireEvent.change(dialogNote, { target: { value: overManual } });
    expect(dialogNote.value).toBe(overManual);
    expect(screen.getByRole("alert").textContent).toBe(
      "A note can have up to 500 characters (20 too many).",
    );
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Add" }).disabled).toBe(true);
    submitForm(dialogNote);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(manualSpy).not.toHaveBeenCalled();
  });

  it("keeps full pasted description in CycleDialog and disables submit over 500 chars (#156)", async () => {
    const createSpy = vi.spyOn(api, "createCycle");
    show(
      <CycleDialog
        spaceId="space-1"
        start={{
          name: "Sprint 1",
          description: "",
          startDate: "2026-12-21",
          endDate: "2026-12-27",
        }}
        onSaved={() => {}}
        onClose={() => {}}
      />,
    );

    const desc = screen.getByLabelText<HTMLTextAreaElement>(/What is it for/);
    expect(desc.hasAttribute("maxlength")).toBe(false);
    const longDesc = `${"c".repeat(547)}END`;
    fireEvent.change(desc, { target: { value: longDesc } });
    expect(desc.value).toBe(longDesc);
    expect(screen.getByRole("alert").textContent).toBe(
      "A description can have up to 500 characters (50 too many).",
    );
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Add cycle" }).disabled).toBe(
      true,
    );
    submitForm(desc);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(createSpy).not.toHaveBeenCalled();

    fireEvent.change(desc, { target: { value: "Finish the fence" } });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Add cycle" }).disabled).toBe(
      false,
    );
  });

  it("keeps full pasted day note in HabitDetails, refuses to save over 300 chars, and saves once shortened (#156)", async () => {
    const { habit } = await api.createHabit({ title: "Walk", targetPerWeek: 5 });
    await api.logHabit({ habitId: habit.id, dateKey: TODAY, completed: true, note: "Ran 5km" });
    const { habits } = await api.listHabits({ dateKey: TODAY });
    const entry = habits.find((h) => h.habit.id === habit.id);
    if (!entry) throw new Error("Habit missing");

    const logSpy = vi.spyOn(api, "logHabit");
    show(<HabitDetails entry={entry} todayKey={TODAY} />);

    const noteInput = await screen.findByLabelText<HTMLInputElement>("Note");
    expect(noteInput.hasAttribute("maxlength")).toBe(false);
    expect(noteInput.value).toBe("Ran 5km");

    const longNote = `${"h".repeat(337)}END`;
    fireEvent.change(noteInput, { target: { value: longNote } });
    expect(noteInput.value).toBe(longNote);
    expect(screen.getByRole("alert").textContent).toBe(
      "A note can have up to 300 characters (40 too many).",
    );
    fireEvent.keyDown(noteInput, { key: "Enter" });
    fireEvent.blur(noteInput);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(logSpy).not.toHaveBeenCalled();
    expect(noteInput.value).toBe(longNote);

    // Shortening back within 300 chars saves on blur
    fireEvent.change(noteInput, { target: { value: "Walked along the river" } });
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.blur(noteInput);
    await waitFor(() => expect(logSpy).toHaveBeenCalledTimes(1));
    await waitFor(async () => {
      const history = await api.getHabitHistory(habit.id, { dateKey: TODAY, days: 1 });
      expect(history.days.at(-1)?.note).toBe("Walked along the river");
    });
  });

  it("keeps full pasted notes in TemplateDialog and disables submit over 20,000 chars (#156)", async () => {
    const createSpy = vi.spyOn(api, "createItemTemplate");
    show(<TemplateDialog spaceId="space-1" labels={[]} onClose={() => {}} />);

    fireEvent.change(screen.getByLabelText("Name of the template"), {
      target: { value: "Release checklist" },
    });
    fireEvent.change(screen.getByLabelText("Title of its items"), {
      target: { value: "Ship release" },
    });

    const notes = screen.getByLabelText<HTMLTextAreaElement>("Notes");
    expect(notes.hasAttribute("maxlength")).toBe(false);
    const longNotes = `${"p".repeat(20_047)}END`;
    fireEvent.change(notes, { target: { value: longNotes } });
    expect(notes.value).toBe(longNotes);
    expect(screen.getByRole("alert").textContent).toBe(
      "Notes can have up to 20,000 characters (50 too many).",
    );
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Add template" }).disabled).toBe(
      true,
    );
    submitForm(notes);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(createSpy).not.toHaveBeenCalled();

    // Shortening within 20,000 chars clears the alert and re-enables submit
    fireEvent.change(notes, { target: { value: "p".repeat(19_000) } });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("19,000 of 20,000")).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Add template" }).disabled).toBe(
      false,
    );
  });
});

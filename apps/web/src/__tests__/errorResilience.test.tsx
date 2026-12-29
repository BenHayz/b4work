import type { Page } from "@b4work/contracts";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RawMarkdownRecovery } from "../editor/RawMarkdownRecovery.tsx";
import { ApiError, api } from "../lib/api.ts";
import { createQueryClient } from "../lib/queryClient.ts";
import { TextDraft } from "../lib/textDraft.ts";
import { ToastProvider } from "../lib/toast.tsx";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import { resetOpenDraftsForTests } from "../lib/useTextDraft.ts";
import { PagesScreen } from "../modules/pages/PagesView.tsx";
import TodayDailyLogSection from "../modules/pages/TodayDailyLogSection.tsx";
import { DraftProblem } from "../ui/DraftProblem.tsx";
import { makeBootstrap, TODAY } from "./fixtures.tsx";
import { click, openPanel, textbox } from "./openPanel.tsx";
import { type RealServer, startServer } from "./realServer.ts";
import { showAt } from "./showAt.tsx";

let server: RealServer;

beforeEach(async () => {
  server = await startServer();
});

afterEach(async () => {
  cleanup();
  localStorage.clear();
  await server.stop();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetItemMutationStateForTests();
  resetOpenDraftsForTests();
});

const DEEP_QUOTES = "> ".repeat(9_000);

describe("resilient items and comments on pathological Markdown", () => {
  it("opens an item with a 9,000-> comment, keeps other comments visible, and lets the user delete it", async () => {
    const { item } = await api.createItem({ title: "Inspect report", type: "task" });
    await api.addItemComment(item.id, { body: "First good comment", kind: "note" });
    server.addEmailComment(item.id, DEEP_QUOTES);
    await api.addItemComment(item.id, { body: "Second good comment", kind: "note" });

    await openPanel(item.id);

    expect(await screen.findByText("First good comment")).toBeTruthy();
    expect(screen.getByText("Second good comment")).toBeTruthy();
    expect(screen.getByText("This text can't be shown with its formatting.")).toBeTruthy();
    expect(screen.queryByText(/Maximum call stack|markedjs/i)).toBeNull();

    // The broken comment can be deleted directly from the item
    const fallbackNotice = screen.getByText("This text can't be shown with its formatting.");
    const brokenComment = fallbackNotice.closest("article");
    expect(brokenComment).toBeTruthy();
    fireEvent.click(
      within(brokenComment as HTMLElement).getByRole("button", { name: "Delete this comment" }),
    );
    await waitFor(() =>
      expect(screen.queryByText("This text can't be shown with its formatting.")).toBeNull(),
    );
    expect(screen.getByText("First good comment")).toBeTruthy();
    expect(screen.getByText("Second good comment")).toBeTruthy();
  });

  it("falls back to raw Markdown recovery when editing item notes with 9,000 > characters", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { item } = await api.createItem({
      title: "Fix notes",
      type: "task",
      description: DEEP_QUOTES,
    });

    await openPanel(item.id);
    expect(await screen.findByText("This text can't be shown with its formatting.")).toBeTruthy();

    click("Edit notes");
    const editor = await screen.findByRole<HTMLTextAreaElement>("textbox", {
      name: "Notes, as Markdown",
    });
    expect(editor.value).toBe(DEEP_QUOTES);
    expect(screen.queryByText(/Maximum call stack|markedjs/i)).toBeNull();

    fireEvent.change(editor, { target: { value: "Clean notes" } });
    click("Save");

    await waitFor(async () => {
      expect((await api.getItem(item.id)).item.description).toBe("Clean notes");
    });
  });

  it("keeps Item Notes recovery open with an inline error when saving fails, then recovers on retry", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { item } = await api.createItem({
      title: "Fix notes when disk full",
      type: "task",
      description: DEEP_QUOTES,
    });

    await openPanel(item.id);
    expect(await screen.findByText("This text can't be shown with its formatting.")).toBeTruthy();

    click("Edit notes");
    const editor = await screen.findByRole<HTMLTextAreaElement>("textbox", {
      name: "Notes, as Markdown",
    });
    fireEvent.change(editor, { target: { value: "Repaired item notes" } });

    server.answerInstead = (request) =>
      request.startsWith("PATCH /api/items/")
        ? Response.json({ error: "The disk is full.", code: "DISK_FULL" }, { status: 507 })
        : undefined;

    click("Save");

    // Recovery mode stays open and shows the inline save error without switching back to formatted
    const alerts = await screen.findAllByRole("alert");
    expect(alerts.some((el) => el.textContent?.includes("The disk is full."))).toBe(true);
    expect(screen.getByRole("textbox", { name: "Notes, as Markdown" })).toBeTruthy();

    // Save button stays enabled so the user can retry once space returns
    const saveButton = screen.getByRole<HTMLButtonElement>("button", { name: "Save" });
    expect(saveButton.disabled).toBe(false);

    server.answerInstead = null;
    fireEvent.click(saveButton);

    await waitFor(async () => {
      expect((await api.getItem(item.id)).item.description).toBe("Repaired item notes");
    });
    await waitFor(() =>
      expect(
        screen.queryByRole("heading", { name: "This text can't be shown with its formatting" }),
      ).toBeNull(),
    );
  });

  it("keeps Daily Log recovery open with an inline error when saving fails, then recovers on retry", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await api.upsertDailyLog({ dateKey: TODAY, spaceId: null, contentMd: DEEP_QUOTES });

    showAt(
      `/today?date=${TODAY}`,
      <TodayDailyLogSection
        dateKey={TODAY}
        todayKey={TODAY}
        bootstrap={makeBootstrap()}
        onOpenItem={() => {}}
      />,
    );

    expect(await screen.findByText("This text can't be shown with its formatting.")).toBeTruthy();
    click("Edit the daily log");
    const editor = await screen.findByRole<HTMLTextAreaElement>("textbox", {
      name: "Daily log, as Markdown",
    });
    fireEvent.change(editor, { target: { value: "Repaired daily log" } });

    server.answerInstead = (request) =>
      request.startsWith("POST /api/pages/daily")
        ? Response.json({ error: "The disk is full.", code: "DISK_FULL" }, { status: 507 })
        : undefined;

    click("Save");

    await waitFor(() => {
      const alerts = screen.getAllByRole("alert");
      expect(alerts.some((el) => el.textContent?.includes("The disk is full."))).toBe(true);
    });
    expect(screen.getByRole("textbox", { name: "Daily log, as Markdown" })).toBeTruthy();

    const saveButton = screen.getByRole<HTMLButtonElement>("button", { name: "Save" });
    expect(saveButton.disabled).toBe(false);

    server.answerInstead = null;
    fireEvent.click(saveButton);

    await waitFor(async () => {
      const { pages } = await api.listPages({
        kind: "daily_log",
        dateKey: TODAY,
        spaceId: null,
        includeContent: true,
      });
      expect(pages[0]?.contentMd).toBe("Repaired daily log");
    });
    await waitFor(() =>
      expect(
        screen.queryByRole("heading", { name: "This text can't be shown with its formatting" }),
      ).toBeNull(),
    );
  });

  it("supports Cmd/Ctrl+S in RawMarkdownRecovery on non-Latin keyboards while ignoring Shift/AltGr", async () => {
    const onSave = vi.fn(async () => {});
    const onRetry = vi.fn();

    // macOS with Russian layout (key: "ы", code: "KeyS")
    vi.stubGlobal("navigator", { platform: "MacIntel", userAgent: "Mozilla/5.0 (Macintosh)" });
    const { rerender } = render(
      <RawMarkdownRecovery label="Notes" value="Before" onSave={onSave} onRetry={onRetry} />,
    );
    const box = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Notes, as Markdown" });
    fireEvent.change(box, { target: { value: "After Cyrillic" } });

    // Cmd+Shift+S and Ctrl+S on Mac should NOT save
    fireEvent.keyDown(box, { key: "ы", code: "KeyS", metaKey: true, shiftKey: true });
    fireEvent.keyDown(box, { key: "ы", code: "KeyS", ctrlKey: true });
    expect(onSave).not.toHaveBeenCalled();

    // Cmd+S on Russian layout saves
    fireEvent.keyDown(box, { key: "ы", code: "KeyS", metaKey: true });
    await waitFor(() => expect(onSave).toHaveBeenCalledWith("After Cyrillic"));
    await waitFor(() => expect(onRetry).toHaveBeenCalledTimes(1));

    // Windows with Greek layout (key: "σ", code: "KeyS")
    onSave.mockClear();
    onRetry.mockClear();
    vi.stubGlobal("navigator", { platform: "Win32", userAgent: "Mozilla/5.0 (Windows NT 10.0)" });
    rerender(
      <RawMarkdownRecovery
        label="Notes"
        value="After Cyrillic"
        onSave={onSave}
        onRetry={onRetry}
      />,
    );
    fireEvent.change(box, { target: { value: "After Greek" } });
    // AltGr (Ctrl+Alt) must NOT trigger save
    fireEvent.keyDown(box, { key: "σ", code: "KeyS", ctrlKey: true, altKey: true });
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.keyDown(box, { key: "σ", code: "KeyS", ctrlKey: true });
    await waitFor(() => expect(onSave).toHaveBeenCalledWith("After Greek"));
    await waitFor(() => expect(onRetry).toHaveBeenCalledTimes(1));
  });

  it("disables DraftProblem choice buttons while saving and shows an inline error when choose fails", async () => {
    let remote = { title: "Plan", contentMd: "Line A\nLine B", version: 1 };
    let resolveSave!: () => void;
    let rejectSave!: (err: Error) => void;
    let mode: "pend" | "ok" = "pend";

    const draft = new TextDraft(remote, {
      load: async () => remote,
      saveText: async (contentMd, { expectedVersion }) => {
        if (expectedVersion !== remote.version) throw new ApiError("Changed", 409, "CONFLICT");
        if (mode === "pend") {
          await new Promise<void>((resolve, reject) => {
            resolveSave = resolve;
            rejectSave = reject;
          });
        }
        remote = { ...remote, contentMd, version: remote.version + 1 };
        return remote;
      },
    });

    // Create a conflict on Line A
    draft.writeText("Line A (mine)\nLine B");
    remote = { ...remote, contentMd: "Line A (theirs)\nLine B", version: 2 };
    draft.receive(remote);
    await waitFor(() => expect(draft.getState().clashes).toHaveLength(1));
    draft.askToChoose(true);

    const queryClient = createQueryClient();
    function Harness() {
      const state = useSyncExternalStore(draft.subscribe, draft.getState);
      return (
        <DraftProblem
          draft={draft}
          state={state}
          lastEdit={{ data: { actorType: "user", actorId: "local" }, refetch: () => {} }}
          history="the versions of this page"
        />
      );
    }

    render(
      <QueryClientProvider client={queryClient}>
        <ToastProvider>
          <Harness />
        </ToastProvider>
      </QueryClientProvider>,
    );

    const dlg = screen.getByRole<HTMLDialogElement>("dialog", {
      name: "Which lines do you want to keep?",
    });
    const useOther = within(dlg).getByRole<HTMLButtonElement>("button", {
      name: "Use the other ones",
    });
    const keepMine = within(dlg).getByRole<HTMLButtonElement>("button", { name: "Keep mine" });
    const later = within(dlg).getByRole<HTMLButtonElement>("button", { name: "Later" });

    // Clicking "Use the other ones" marks the dialog busy and disables all buttons while saving
    fireEvent.click(useOther);
    await waitFor(() => {
      expect(useOther.disabled).toBe(true);
      expect(keepMine.disabled).toBe(true);
      expect(later.disabled).toBe(true);
    });
    const escapeEvent = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      dlg.dispatchEvent(escapeEvent);
    });
    expect(escapeEvent.defaultPrevented).toBe(true);

    // Rejecting the save keeps the dialog open, shows an inline alert, and preserves user edits
    await act(async () => {
      rejectSave(new ApiError("The disk is full.", 507, "DISK_FULL"));
    });
    const alert = await within(dlg).findByRole("alert");
    expect(alert.textContent).toContain("Not saved. The disk is full.");
    expect(draft.getState().contentMd).toBe("Line A (mine)\nLine B");
    expect(draft.getState().clashes).toHaveLength(1);
    expect(useOther.disabled).toBe(false);
    expect(keepMine.disabled).toBe(false);

    // Retrying once storage works completes the resolution and closes the dialog
    mode = "ok";
    fireEvent.click(useOther);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(remote.contentMd).toBe("Line A (theirs)\nLine B");
    expect(draft.isSaved).toBe(true);
    // Keep reference used so TS doesn't complain about resolveSave
    expect(typeof resolveSave).toBe("function");
  });

  it("truncates notes and comments over 50,000 characters until Show all is clicked", async () => {
    const longNotes = `Start of notes.\n\n${"Notes body text. ".repeat(3_500)}\n\nEND_OF_NOTES`;
    const longComment = `Start of comment.\n\n${"Comment body text. ".repeat(3_500)}\n\nEND_OF_COMMENT`;
    const { item } = await api.createItem({
      title: "Long log",
      type: "task",
      description: longNotes,
    });
    server.addEmailComment(item.id, longComment);

    await openPanel(item.id);
    expect(await screen.findByText("Start of notes.")).toBeTruthy();
    expect(await screen.findByText("Start of comment.")).toBeTruthy();
    expect(screen.queryByText("END_OF_NOTES")).toBeNull();
    expect(screen.queryByText("END_OF_COMMENT")).toBeNull();

    const showAllButtons = screen.getAllByRole("button", { name: /^Show all \(/ });
    expect(showAllButtons).toHaveLength(2);
    for (const button of showAllButtons) fireEvent.click(button);

    expect(screen.getByText("END_OF_NOTES")).toBeTruthy();
    expect(screen.getByText("END_OF_COMMENT")).toBeTruthy();
  });
});

describe("resilient Pages with a 9,000-> page", () => {
  async function openPages(initialPage: Page, spaceId?: string) {
    const { modules, spaces, pins } = await api.getBootstrap(TODAY);
    const space = spaces.find((entry) => entry.space.id === spaceId);
    const path = space ? `/s/${space.space.slug}` : "/pages";
    return showAt(
      `${path}?page=${initialPage.id}`,
      <PagesScreen
        modules={space?.modules ?? modules}
        spaces={spaces}
        pins={pins ?? []}
        spaceId={spaceId}
        onOpenItem={() => {}}
      />,
    );
  }

  it("keeps the global page list intact, lets another page open, and repairs the broken page in raw Markdown", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await api.createPage({
      title: "Good page",
      contentMd: "Normal readable content",
    });
    await new Promise((resolve) => setTimeout(resolve, 2));
    const { page: brokenPage } = await api.createPage({
      title: "Broken page",
      contentMd: DEEP_QUOTES,
    });

    await openPages(brokenPage);

    // Page list remains intact and shows both pages
    const list = within(await screen.findByRole("region", { name: "List of pages" }));
    expect(await list.findByRole("link", { name: /^Broken page/ })).toBeTruthy();
    expect(list.getByRole("link", { name: /^Good page/ })).toBeTruthy();

    // Editor falls back to plain-language recovery with editable raw Markdown
    expect(
      await screen.findByRole("heading", { name: "This page can't be shown with its formatting" }),
    ).toBeTruthy();
    expect(screen.queryByText(/Maximum call stack|markedjs|github\.com/i)).toBeNull();
    const rawBox = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Broken page, as Markdown",
    });
    expect(rawBox.value).toBe(DEEP_QUOTES);

    // Switching to another page clears the error right away without pressing "Try again"
    fireEvent.click(list.getByRole("link", { name: /^Good page/ }));
    await waitFor(() => expect(textbox("Page title").value).toBe("Good page"));
    expect(
      screen.queryByRole("heading", { name: "This page can't be shown with its formatting" }),
    ).toBeNull();
    expect(await screen.findByText("Normal readable content")).toBeTruthy();

    // Switching back to the broken page lets the user Discard or Save repaired Markdown
    fireEvent.click(list.getByRole("link", { name: /^Broken page/ }));
    const rawAgain = await screen.findByRole<HTMLTextAreaElement>("textbox", {
      name: "Broken page, as Markdown",
    });
    fireEvent.change(rawAgain, { target: { value: "Temporary edit" } });
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(rawAgain.value).toBe(DEEP_QUOTES);

    fireEvent.change(rawAgain, { target: { value: "Repaired page text" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(async () => {
      expect((await api.getPage(brokenPage.id)).page.contentMd).toBe("Repaired page text");
    });
    await waitFor(() =>
      expect(
        screen.queryByRole("heading", { name: "This page can't be shown with its formatting" }),
      ).toBeNull(),
    );
    expect(await screen.findByText("Repaired page text")).toBeTruthy();
  });

  it("keeps the Space Pages list intact and opens another page after a 9,000-> page", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { space } = await api.createSpace({ name: "Workshop", template: "project" });
    const { page: goodPage } = await api.createPage({
      title: "Clean notes",
      contentMd: "Ready for Monday",
      spaceId: space.id,
    });
    await new Promise((resolve) => setTimeout(resolve, 2));
    const { page: brokenPage } = await api.createPage({
      title: "Broken notes",
      contentMd: DEEP_QUOTES,
      spaceId: space.id,
    });

    await openPages(brokenPage, space.id);

    const list = within(await screen.findByRole("region", { name: "List of pages" }));
    expect(await list.findByRole("link", { name: /^Broken notes/ })).toBeTruthy();
    expect(list.getByRole("link", { name: /^Clean notes/ })).toBeTruthy();
    expect(
      await screen.findByRole("heading", { name: "This page can't be shown with its formatting" }),
    ).toBeTruthy();

    fireEvent.click(list.getByRole("link", { name: /^Clean notes/ }));
    await waitFor(() => expect(textbox("Page title").value).toBe("Clean notes"));
    expect(await screen.findByText("Ready for Monday")).toBeTruthy();
    expect((await api.getPage(goodPage.id)).page.title).toBe("Clean notes");
  });

  it("recovers cleanly to raw Markdown when a page has 40,000 repetitions of _a*", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const adversarial = "_a*".repeat(40_000);
    const { page } = await api.createPage({
      title: "Slow emphasis page",
      contentMd: adversarial,
    });

    const started = performance.now();
    await openPages(page);
    expect(
      await screen.findByRole("heading", { name: "This page can't be shown with its formatting" }),
    ).toBeTruthy();
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(
      screen.getByRole<HTMLTextAreaElement>("textbox", {
        name: "Slow emphasis page, as Markdown",
      }).value,
    ).toBe(adversarial);
  });
});

import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import { click, textbox, undo } from "./openPanel.tsx";
import { inPanel, message, openWork, panel, switchOnT3 } from "./openWork.tsx";
import { type RealServer, startServer } from "./realServer.ts";

let server: RealServer;
let spaceId: string;
let writeText: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  server = await startServer();
  spaceId = (await api.createSpace({ name: "Recipes", template: "project" })).space.id;
  writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText },
    configurable: true,
  });
});

afterEach(async () => {
  cleanup();
  await server.stop();
  resetItemMutationStateForTests();
  vi.restoreAllMocks();
});

async function addItem(title: string, parentId?: string) {
  return (await api.createItem({ spaceId, title, type: "task", parentId })).item;
}

describe("Agent answer visibility in the web app (#134)", () => {
  it("shows honest non-T3 toasts with Copy and Undo for answers and change requests, and splits With agents into two groups", async () => {
    const season = await addItem("Sort by season");
    const print = await addItem("Print a recipe");
    const search = await addItem("Search by name");

    await server.asAgent("claude-code", "POST", "/api/commands/agents.start_work", {
      itemId: search.id,
      note: "On it",
    });
    await server.asAgent("claude-code", "POST", "/api/commands/agents.ask_human", {
      itemId: season.id,
      question: "Which month starts summer?",
      answers: ["June (Recommended)", "July"],
    });
    await server.asAgent("claude-code", "POST", "/api/commands/agents.finish_work", {
      itemId: print.id,
      summary: "Added print styles",
    });

    const { refresh } = await openWork();
    await screen.findByText("Which month starts summer?");

    // 1. Answering a non-T3 question shows honest toast + Copy button + Undo
    click('June, recommended: "Sort by season"');
    const answerToast = await message("Answered. Tell Claude Code to go on");
    expect(answerToast.getByRole("button", { name: "Undo" })).toBeTruthy();
    fireEvent.click(answerToast.getByRole("button", { name: "Copy" }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith('I answered in B4Work: "Sort by season". Go on.'),
    );

    // 2. Asking for changes on non-T3 handed-in work shows honest change toast + Copy + Undo
    click('Ask for changes: "Print a recipe"');
    fireEvent.change(textbox('Reply to "Print a recipe"'), {
      target: { value: "In landscape, please" },
    });
    click("Reply to the agent");
    const changesToast = await message("Asked Claude Code for changes. Tell Claude Code to go on");
    expect(changesToast.getByRole("button", { name: "Undo" })).toBeTruthy();
    expect(changesToast.getByRole("button", { name: "Copy" })).toBeTruthy();

    // 3. Agents -> With agents splits into "Answered, not read yet" (with Copy) and "Working on it"
    const unreadGroup = within(
      await screen.findByRole("region", { name: "Answered, not read yet" }),
    );
    expect(unreadGroup.getByText("Sort by season")).toBeTruthy();
    expect(unreadGroup.getByText("Print a recipe")).toBeTruthy();
    const copySeasonBtn = unreadGroup.getByRole("button", {
      name: 'Copy message for agent: "Sort by season"',
    });
    writeText.mockClear();
    fireEvent.click(copySeasonBtn);
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith('I answered in B4Work: "Sort by season". Go on.'),
    );

    const workingGroup = within(screen.getByRole("region", { name: "Working on it" }));
    expect(workingGroup.getByText("Search by name")).toBeTruthy();
    expect(workingGroup.queryByRole("button", { name: /^Copy message for agent:/ })).toBeNull();

    // 4. Once an agent reads "Sort by season" (GET /api/items/:id), it moves to "Working on it"
    await server.asAgent("claude-code", "GET", `/api/items/${season.id}`);
    await refresh();
    await waitFor(() => {
      const updatedUnread = within(screen.getByRole("region", { name: "Answered, not read yet" }));
      expect(updatedUnread.queryByText("Sort by season")).toBeNull();
      expect(updatedUnread.getByText("Print a recipe")).toBeTruthy();
    });
    const updatedWorking = within(screen.getByRole("region", { name: "Working on it" }));
    expect(updatedWorking.getByText("Sort by season")).toBeTruthy();
    expect(updatedWorking.getByText("Search by name")).toBeTruthy();

    // 5. Once an agent comments on "Print a recipe", no unread answers remain and split headings vanish
    await server.asAgent("claude-code", "POST", "/api/commands/items.add_comment", {
      itemId: print.id,
      body: "Switching print styles to landscape.",
    });
    await refresh();
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "Answered, not read yet" })).toBeNull(),
    );
    expect(screen.queryByRole("region", { name: "Working on it" })).toBeNull();
  });

  it("writes an uneditable Approved comment on Looks good, warns honestly without T3 Code, preserves open-subtask hint and Undo", async () => {
    const times = await addItem("Show long times");
    await addItem("Check minutes formatting", times.id);

    await server.asAgent("claude-code", "POST", "/api/commands/agents.finish_work", {
      itemId: times.id,
      summary: "Formatted in hours and minutes",
    });

    await openWork(times);
    fireEvent.click(await inPanel("Looks good"));

    const okToast = await message(
      'Completed "Show long times". Claude Code wasn\'t notified automatically. 1 subtask is still open',
    );
    expect(okToast.getByRole("button", { name: "Complete them" })).toBeTruthy();
    expect(okToast.getByRole("button", { name: "Undo" })).toBeTruthy();

    // The thread renders the Approved comment badge with no Edit pencil
    const approvedBadge = await panel().findByText("Approved");
    const commentArticle = approvedBadge.closest("article") as HTMLElement;
    expect(within(commentArticle).getByText("Looks good")).toBeTruthy();
    expect(within(commentArticle).queryByRole("button", { name: "Edit this comment" })).toBeNull();

    // Undo removes the approval and restores the item to Needs me
    await undo(
      'Completed "Show long times". Claude Code wasn\'t notified automatically. 1 subtask is still open',
    );
    await waitFor(() => expect(panel().queryByText("Approved")).toBeNull());
    await panel().findByRole("button", { name: "Looks good" });
  });

  it("keeps T3 Code delivered replies in Working on it without a Copy button", async () => {
    const bakery = await switchOnT3(server);
    const { item, chatId } = await bakery.addStarted("Bake sourdough");
    await bakery.ask(item, chatId, "How many loaves?", ["Two (Recommended)", "Four"]);

    const { refresh } = await openWork();
    await screen.findByText("How many loaves?");
    click('Two, recommended: "Bake sourdough"');
    await message('Answered "Two" on "Bake sourdough"');
    await waitFor(() => expect(bakery.sent()).toEqual([["chat-1", "Two"]]));

    await refresh();
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "Answered, not read yet" })).toBeNull(),
    );
    expect(screen.queryByRole("button", { name: /^Copy message for agent:/ })).toBeNull();
  });
});

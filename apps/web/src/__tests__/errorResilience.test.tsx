import type { Page } from "@b4work/contracts";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import { PagesScreen } from "../modules/pages/PagesView.tsx";
import { TODAY } from "./fixtures.tsx";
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
  vi.restoreAllMocks();
  resetItemMutationStateForTests();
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

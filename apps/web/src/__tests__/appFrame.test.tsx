import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import { openFrame } from "./openFrame.tsx";
import { type RealServer, startServer } from "./realServer.ts";

let server: RealServer;

beforeEach(async () => {
  server = await startServer();
  await api.completeOnboarding({ presetId: "life_os", seedStarterSpaces: false });
});

afterEach(async () => {
  cleanup();
  localStorage.clear();
  await server.stop();
  resetItemMutationStateForTests();
});

const addItem = async (title: string, spaceId: string | null = null) =>
  (await api.createItem({ title, type: "task", spaceId })).item;
const addSpace = async (name: string) =>
  (await api.createSpace({ name, template: "project" })).space.id;
const sidebar = () => within(screen.getByRole("navigation", { name: "Workspace navigation" }));
const press = (key: string, more: KeyboardEventInit = {}) =>
  fireEvent.keyDown(document.activeElement ?? document.body, { key, ...more });
const titles = async () => (await api.listItems()).items.map(({ title }) => title).sort();

describe("the sidebar", () => {
  it("leads to everything that is switched on, and says where something waits", async () => {
    const website = await addSpace("Website");
    await addItem("Draw a logo", website);
    await api.createItem({ title: "An idea" });
    await api.setModule("habits", { globalMode: "disabled" });
    await openFrame("/today");
    const links = sidebar().getAllByRole("link");
    expect(links.map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
      ["Today", "/today"],
      ["Intake1", "/intake"],
      ["Calendar", "/calendar"],
      ["Pages", "/pages"],
      ["Metrics", "/metrics"],
      ["Agents", "/agents"],
      ["Views", "/views"],
      ["Website1", "/s/website"],
      ["General1", "/s/website/l/general"],
      ["Personal1", "/s/personal"],
      ["General", "/s/personal/l/general"],
      ["Inbox1", "/s/personal/l/inbox"],
    ]);
    expect(sidebar().getByRole("link", { name: "Today" }).getAttribute("aria-current")).toBe(
      "page",
    );
  });

  it("has what someone pinned, and lets go of it", async () => {
    await openFrame("/today");
    expect(sidebar().queryByText("Pinned")).toBeNull();
    cleanup();

    const website = await addSpace("Website");
    const item = await addItem("Draw a logo");
    const { page } = await api.createPage({ title: "Plan", contentMd: "", spaceId: website });
    const { smartView } = await api.createSmartView({
      name: "Due soon",
      icon: "calendar",
      filter: { dueWindow: "next_7d", blockedState: "all", includeCompleted: false },
    });
    await api.togglePin({ entityType: "item", id: item.id });
    await api.togglePin({ entityType: "page", id: page.id });
    await api.togglePin({ entityType: "smart_view", id: smartView.id });
    const { onOpenItem, where } = await openFrame("/today");
    sidebar().getByText("Pinned");
    fireEvent.click(sidebar().getByRole("button", { name: /Draw a logo$/ }));
    expect(onOpenItem).toHaveBeenCalledWith(item.id);
    fireEvent.click(sidebar().getByRole("button", { name: /Plan$/ }));
    await waitFor(() => expect(where()).toBe(`/pages?page=${page.id}`));
    fireEvent.click(sidebar().getByRole("button", { name: /Due soon$/ }));
    await waitFor(() => expect(where()).toBe(`/views?view=${smartView.id}`));

    fireEvent.click(sidebar().getByRole("button", { name: 'Unpin "Plan"' }));
    await waitFor(() => expect(sidebar().queryByText("Plan")).toBeNull());
    sidebar().getByText("Draw a logo");

    // Remaining pinned entries expose drag handles and persist reordering
    expect(sidebar().getByRole("button", { name: 'Drag "Draw a logo"' })).toBeTruthy();
    expect(sidebar().getByRole("button", { name: 'Drag "Due soon"' })).toBeTruthy();
    const reordered = await api.reorderPins({
      pins: [
        { entityType: "smart_view", id: smartView.id },
        { entityType: "item", id: item.id },
      ],
    });
    expect(reordered.pins.map((p) => p.title)).toEqual(["Due soon", "Draw a logo"]);
  });

  it("explains Spaces to someone without any, and makes one", async () => {
    const { where } = await openFrame("/today");
    sidebar().getByText("None yet. Add one for each area of your work or life.");
    fireEvent.click(sidebar().getByRole("button", { name: "New Space" }));
    const dialog = within(screen.getByRole("dialog", { name: "New Space" }));
    fireEvent.change(dialog.getByRole("textbox", { name: "Name" }), { target: { value: "Home" } });
    server.answerInstead = (request) =>
      request === "POST /api/spaces"
        ? new Response(JSON.stringify({ error: "The disk is full" }), { status: 500 })
        : undefined;
    fireEvent.click(dialog.getByRole("button", { name: "Create" }));
    expect((await dialog.findByRole("alert")).textContent).toBe("The disk is full");
    server.answerInstead = null;
    fireEvent.click(dialog.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(where()).toBe("/s/home"));
    sidebar().getByRole("link", { name: "Home" });
  });

  it("makes room for the page, and remembers that", async () => {
    await openFrame("/today");
    press("\\", { ctrlKey: true });
    fireEvent.click(screen.getByRole("button", { name: "Expand sidebar" }));
    expect(screen.queryByRole("button", { name: "Expand sidebar" })).toBeNull();
    // Secondary universal sidebar shortcut (Ctrl+B / ⌘B, including non-Latin KeyB)
    press("и", { code: "KeyB", ctrlKey: true });
    screen.getByRole("button", { name: "Expand sidebar" });
    press("b", { code: "KeyB", ctrlKey: true });
    expect(screen.queryByRole("button", { name: "Expand sidebar" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Collapse sidebar" }));
    cleanup();
    await openFrame("/today");
    // The search is still one click away
    expect(screen.getAllByRole("button", { name: /^Search or add an item/ })).toHaveLength(2);
    screen.getByRole("button", { name: "Expand sidebar" });
  });

  it("only speaks of the connection when there is a problem", async () => {
    await openFrame("/today");
    expect(screen.queryByText("Connecting…")).toBeNull();
    cleanup();
    await openFrame("/today", { syncStatus: "offline" });
    screen.getByText("B4Work isn't running");
    expect(screen.getByRole("alert").textContent).toContain(
      "B4Work isn't running, so nothing is saved right now.",
    );
    cleanup();
    const onRetryBootstrap = vi.fn();
    await openFrame("/today", { refetchError: new Error("Failed to fetch"), onRetryBootstrap });
    // The words of the browser would say nothing to most people
    expect(screen.getByRole("alert").textContent).toBe(
      "B4Work doesn't answer right now. You see what was there before.Try again",
    );
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetryBootstrap).toHaveBeenCalledOnce();
  });
});

describe("undoing the last change", () => {
  it("takes back one change after the other, and does them again", async () => {
    const { id } = await addItem("Paint the fence");
    await api.updateItem(id, { title: "Paint the door" });
    await openFrame("/today");
    press("z", { ctrlKey: true });
    await screen.findByText(/^Undid: /);
    expect(await titles()).toEqual(["Paint the fence"]);
    press("z", { ctrlKey: true });
    await waitFor(async () => expect(await titles()).toEqual([]));
    press("z", { ctrlKey: true, shiftKey: true });
    await screen.findByText(/^Redid: /);
    expect(await titles()).toEqual(["Paint the fence"]);
    press("y", { ctrlKey: true });
    await waitFor(async () => expect(await titles()).toEqual(["Paint the door"]));
    press("y", { ctrlKey: true });
    await screen.findByText("Nothing to redo");
    // One message at a time, because each is about the last change
    expect(
      screen.getAllByRole("status").filter((el) => !el.id.startsWith("DndLiveRegion")),
    ).toHaveLength(1);
  });

  it("takes back what its message is about, also when it wasn't the last change", async () => {
    await addItem("Paint the fence");
    await openFrame("/today");
    press("z", { ctrlKey: true });
    await screen.findByText(/^Undid: /);
    await addItem("Something newer");
    fireEvent.click(screen.getByRole("button", { name: "Redo" }));
    await screen.findByText(/^Redid: /);
    expect(await titles()).toEqual(["Paint the fence", "Something newer"]);
  });

  it("goes past a change that someone else built on", async () => {
    const { id } = await addItem("Paint the fence");
    await addItem("Buy milk");
    await api.updateItem(id, { title: "Paint the door" });
    await server.asAgent("codex", "POST", "/api/commands/items.update", {
      id,
      title: "Paint the red door",
    });
    const { client } = await openFrame("/today");
    press("z", { ctrlKey: true });
    const problem = await screen.findByRole("alert");
    const goOn = "Leave it, and undo the one before";
    fireEvent.click(within(problem).getByRole("button", { name: goOn }));
    await screen.findByText(/^Undid: /);
    expect(await titles()).toEqual(["Paint the red door"]);
    // It is not in the way of the next change, either
    await addItem("Buy bread");
    await act(() => client.invalidateQueries());
    press("z", { ctrlKey: true });
    await waitFor(async () => expect(await titles()).toEqual(["Paint the red door"]));
  });
});

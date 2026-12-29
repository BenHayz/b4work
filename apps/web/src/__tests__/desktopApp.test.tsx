import type {
  DesktopApp,
  DesktopCommand,
  DesktopFindResult,
  DesktopSettings,
} from "@b4work/contracts/desktop";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { createQueryClient } from "../lib/queryClient.ts";
import { setTheme } from "../lib/theme.ts";
import { ToastProvider } from "../lib/toast.tsx";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import { createAppRouter } from "../router.tsx";
import { DesktopCards } from "../settings/DesktopCards.tsx";
import "../shell/AddWindow.tsx"; // Otherwise the first test waits for it
import { show } from "./fixtures.tsx";
import { openFrame } from "./openFrame.tsx";
import { type RealServer, startServer } from "./realServer.ts";

let server: RealServer;
/** Streams of changes that a page listens to. */
let streams: number;
/** What the app does for a page, without a window or a menu bar. */
let app: { [Name in keyof DesktopApp]: ReturnType<typeof vi.fn<DesktopApp[Name]>> };
let settings: DesktopSettings;
/** What the app asks for, as when someone chooses something in a menu. */
let choose: (command: DesktopCommand) => void;
/** Live match counts reported back from Electron's findInPage. */
let reportFind: (result: DesktopFindResult) => void;

beforeEach(async () => {
  server = await startServer();
  await api.completeOnboarding({ presetId: "life_os", seedStarterSpaces: false });
  streams = 0;
  vi.stubGlobal(
    "EventSource",
    class {
      constructor() {
        streams += 1;
      }
      addEventListener() {}
      removeEventListener() {}
      close() {}
    },
  );

  settings = { atLogin: "off", addKeys: "Control+Command+B", areAddKeysTaken: false };
  app = {
    showWindow: vi.fn(async () => {}),
    showCount: vi.fn(async () => {}),
    setTheme: vi.fn(async () => {}),
    start: vi.fn(async () => {}),
    renewSession: vi.fn(async () => false),
    readSettings: vi.fn(async () => settings),
    changeSettings: vi.fn(async ({ opensAtLogin, addKeys }) => {
      if (opensAtLogin !== undefined) settings = { ...settings, atLogin: "on" };
      if (addKeys !== undefined) settings = { ...settings, addKeys };
      return settings;
    }),
    closeAddWindow: vi.fn(async () => {}),
    openItem: vi.fn(async () => {}),
    findInPage: vi.fn(async () => {}),
    stopFindInPage: vi.fn(async () => {}),
    pickFolder: vi.fn(async () => null),
    onCommand: vi.fn((listener) => {
      choose = (command) => act(() => listener(command));
      return () => {};
    }),
    onFindResult: vi.fn((listener) => {
      reportFind = (result) => act(() => listener(result));
      return () => {};
    }),
  };
  window.b4workDesktop = app;
});

afterEach(async () => {
  cleanup();
  window.b4workDesktop = undefined;
  localStorage.clear();
  window.history.replaceState(null, "", "/");
  await server.stop();
  resetItemMutationStateForTests();
});

/** Opens B4Work at an address, with everything that a window of it has. */
function open(address: string) {
  window.history.replaceState(null, "", address);
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false } });
  render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <RouterProvider router={createAppRouter()} />
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe("the small window for a new item", () => {
  const field = () => screen.findByRole<HTMLInputElement>("combobox", { name: "Add an item" });
  const type = async (text: string) => fireEvent.change(await field(), { target: { value: text } });
  const press = async (key: string) => fireEvent.keyDown(await field(), { key });
  const titles = async () => (await api.listItems()).items.map(({ title }) => title);

  it("adds an item, goes away, and is empty the next time", async () => {
    open("/add");
    await type("Water the plants tomorrow");
    await screen.findByRole("option", { name: /for tomorrow/ });
    await press("Enter");
    await waitFor(() => expect(app.closeAddWindow).toHaveBeenCalledOnce());
    expect(await titles()).toEqual(["Water the plants"]);
    await waitFor(async () => expect((await field()).value).toBe(""));
  });

  it("has nothing else in it, and leaves listening to the usual window", async () => {
    open("/add");
    await field();
    expect(screen.queryByRole("navigation")).toBeNull();
    expect(app.showCount).not.toHaveBeenCalled();
    expect(streams).toBe(0);
  });

  it("forgets a text that someone gives up", async () => {
    open("/add");
    await type("Something");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(app.closeAddWindow).toHaveBeenCalledOnce();
    expect((await field()).value).toBe("");
    expect(await titles()).toEqual([]);
  });

  it("opens an item that is there already in the usual window", async () => {
    const { item } = await api.createItem({ title: "Paint the fence" });
    open("/add");
    await type("paint fence");
    const found = await screen.findByRole("group", { name: "Already there" });
    fireEvent.click(within(found).getByRole("option", { name: /Paint the fence/ }));
    expect(app.openItem).toHaveBeenCalledWith(item.id);
    expect(app.closeAddWindow).toHaveBeenCalledOnce();
  });

  it("knows what has changed since it was open the last time", async () => {
    open("/add");
    await field();
    await api.createSpace({ name: "Garden", template: "project" });
    choose("add");
    await type("Water the plants #garden");
    await screen.findByRole("option", { name: /to Garden/ });
  });

  it("can start B4Work when it has stopped", async () => {
    server.answerInstead = () => new Response(null, { status: 503 });
    app.start.mockImplementation(async () => {
      server.answerInstead = null;
    });
    open("/add");
    await screen.findByText("B4Work doesn't answer right now.");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await field();
  });

  it("asks for the first steps before it adds anything", async () => {
    await server.stop();
    server = await startServer();
    open("/add");
    await screen.findByText("Open B4Work first, and choose what you want to use it for.");
  });

  it("is only there in the app", async () => {
    window.b4workDesktop = undefined;
    open("/add");
    await screen.findByRole("navigation", { name: "Workspace navigation" });
    await waitFor(() => expect(window.location.pathname).toBe("/today"));
  });
});

describe("in a window of the desktop app", () => {
  it("the menus do the same as the keys", async () => {
    const { onOpenItem, where } = await openFrame("/today");
    choose("search");
    await screen.findByRole("dialog", { name: "Search" });
    choose("add"); // Another dialog is open
    expect(screen.queryByRole("dialog", { name: "Add an item" })).toBeNull();
    choose("search");
    expect(screen.queryByRole("dialog")).toBeNull();
    choose("add");
    await screen.findByRole("dialog", { name: "Add an item" });
    fireEvent.click(screen.getByRole("button", { name: "Close" }));

    choose("sidebar");
    screen.getByRole("button", { name: "Expand sidebar" });
    choose("settings");
    await waitFor(() => expect(where()).toBe("/settings"));
    choose({ item: "item-1" });
    expect(onOpenItem).toHaveBeenCalledWith("item-1");
  });

  it("opens a compact find bar on Find, steps with Find Next/Previous, and closes on Escape", async () => {
    await openFrame("/today");
    expect(screen.queryByRole("searchbox", { name: "Find on page" })).toBeNull();

    choose("find");
    const box = screen.getByRole<HTMLInputElement>("searchbox", { name: "Find on page" });
    fireEvent.change(box, { target: { value: "cuckoo" } });
    expect(app.findInPage).toHaveBeenLastCalledWith("cuckoo", { forward: true, isNew: true });

    reportFind({ activeMatch: 1, matches: 3 });
    expect(screen.getByText("1/3")).toBeTruthy();

    choose("findNext");
    expect(app.findInPage).toHaveBeenLastCalledWith("cuckoo", { forward: true, isNew: false });

    choose("findPrevious");
    expect(app.findInPage).toHaveBeenLastCalledWith("cuckoo", { forward: false, isNew: false });

    fireEvent.keyDown(box, { key: "Enter" });
    expect(app.findInPage).toHaveBeenLastCalledWith("cuckoo", { forward: true, isNew: false });
    fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
    expect(app.findInPage).toHaveBeenLastCalledWith("cuckoo", { forward: false, isNew: false });

    reportFind({ activeMatch: 0, matches: 0 });
    expect(screen.getByText("0/0")).toBeTruthy();

    fireEvent.keyDown(box, { key: "Escape" });
    expect(screen.queryByRole("searchbox", { name: "Find on page" })).toBeNull();
    expect(app.stopFindInPage).toHaveBeenCalled();
  });

  it("focuses the find bar immediately on ⌘F, restores focus on Escape, and closes before an open item (#271)", async () => {
    const { item } = await api.createItem({ title: "Check focus order" });
    open(`/today?item=${item.id}`);
    const panel = await screen.findByRole("complementary", { name: "Item" });
    const closeItem = within(panel).getByRole("button", { name: "Close the item" });
    closeItem.focus();
    expect(document.activeElement).toBe(closeItem);

    // Opening Find puts focus straight into the searchbox without waiting for an animation frame
    choose("find");
    const box = screen.getByRole<HTMLInputElement>("searchbox", { name: "Find on page" });
    expect(document.activeElement).toBe(box);

    // Typing and re-triggering Find after blurring re-focuses and selects the query
    fireEvent.change(box, { target: { value: "focus" } });
    closeItem.focus();
    expect(document.activeElement).toBe(closeItem);
    choose("find");
    expect(document.activeElement).toBe(box);
    expect(box.selectionStart).toBe(0);
    expect(box.selectionEnd).toBe("focus".length);

    // Pressing Escape inside the find bar closes it, restores focus, and leaves the item open
    fireEvent.keyDown(box, { key: "Escape" });
    expect(screen.queryByRole("searchbox", { name: "Find on page" })).toBeNull();
    expect(screen.getByRole("complementary", { name: "Item" })).toBeTruthy();
    expect(document.activeElement).toBe(closeItem);

    // Re-opening Find, clicking back onto the page, and pressing Escape closes ONLY the find bar
    choose("find");
    const reopenedBox = screen.getByRole<HTMLInputElement>("searchbox", { name: "Find on page" });
    expect(document.activeElement).toBe(reopenedBox);
    reopenedBox.blur();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("searchbox", { name: "Find on page" })).toBeNull();
    expect(screen.getByRole("complementary", { name: "Item" })).toBeTruthy();
    expect(document.activeElement).toBe(closeItem);

    // Second Escape closes the open item
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("complementary", { name: "Item" })).toBeNull());
  });

  it("closes the find bar on Escape before clearing selected rows (#271)", async () => {
    const { space } = await api.createSpace({ name: "Find Test", template: "project" });
    await api.createItem({ spaceId: space.id, title: "Alpha row" });
    await api.createItem({ spaceId: space.id, title: "Beta row" });
    open(`/s/${space.slug}?view=list`);
    await screen.findByText("Alpha row");

    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    fireEvent.click(screen.getByRole("checkbox", { name: 'Select "Alpha row"' }));
    expect(screen.getByText("1 selected")).toBeTruthy();

    choose("find");
    const box = screen.getByRole<HTMLInputElement>("searchbox", { name: "Find on page" });
    expect(document.activeElement).toBe(box);

    // Move focus out of the find bar (as after clicking the page) and press Escape
    box.blur();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("searchbox", { name: "Find on page" })).toBeNull();
    expect(screen.getByText("1 selected")).toBeTruthy();

    // Second Escape clears the selection
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByText("1 selected")).toBeNull();
  });

  it("asks the focused page editor first on Edit -> Find... before opening the app Find bar (#149)", async () => {
    const { page } = await api.createPage({
      title: "Bees",
      contentMd: "One beekeeper and another beekeeper",
    });
    open(`/pages?page=${page.id}`);
    const editorBox = await screen.findByRole("textbox", { name: "Bees" });
    editorBox.focus();

    // With focus inside the editor, Edit -> Find... opens the editor's Find & replace bar
    choose("find");
    const editorFind = await screen.findByRole("search", { name: "Find and replace" });
    expect(screen.queryByRole("searchbox", { name: "Find on page" })).toBeNull();
    expect(app.findInPage).not.toHaveBeenCalled();

    const findInput = within(editorFind).getByRole("searchbox", { name: "Find" });
    fireEvent.change(findInput, { target: { value: "beekeeper" } });
    expect(within(editorFind).getByText("1 of 2")).toBeTruthy();

    choose("findNext");
    expect(within(editorFind).getByText("2 of 2")).toBeTruthy();
    choose("findPrevious");
    expect(within(editorFind).getByText("1 of 2")).toBeTruthy();
    expect(app.findInPage).not.toHaveBeenCalled();

    // Close the editor bar, move focus outside the editor, and Edit -> Find... opens the app Find bar
    fireEvent.keyDown(findInput, { key: "Escape" });
    expect(screen.queryByRole("search", { name: "Find and replace" })).toBeNull();
    const titleField = screen.getByRole("textbox", { name: "Page title" });
    titleField.focus();
    choose("find");
    expect(screen.getByRole("searchbox", { name: "Find on page" })).toBeTruthy();
  });

  it("the buttons of the window take the place of the name", async () => {
    await openFrame("/today");
    expect(screen.queryByText("B4Work")).toBeNull();
    cleanup();
    window.b4workDesktop = undefined;
    await openFrame("/today");
    screen.getByText("B4Work");
  });

  it("the app gets the colors, and says how much waits for you", async () => {
    await api.createItem({ title: "Paint the fence", waitingOn: "me" });
    open("/today");
    await waitFor(() => expect(app.showCount).toHaveBeenLastCalledWith(1));
    setTheme("light");
    expect(app.setTheme).toHaveBeenLastCalledWith("light");
  });

  it("one button starts B4Work again", async () => {
    server.answerInstead = () => new Response(null, { status: 503 });
    app.start.mockImplementation(async () => {
      server.answerInstead = null;
    });
    open("/today");
    await screen.findByText("B4Work is not running");
    expect(screen.queryByText(/in a terminal/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Start it" }));
    await screen.findByRole("navigation", { name: "Workspace navigation" });
    expect(app.start).toHaveBeenCalledOnce();
  });

  it("opens the linked item when visiting /?item=<id> (as from a calendar event URL)", async () => {
    const { item } = await api.createItem({ title: "Renew the web address" });
    open(`/?item=${item.id}`);
    const panel = await screen.findByRole("complementary", { name: "Item" });
    await within(panel).findByDisplayValue("Renew the web address");
  });
});

describe("the settings of the desktop app", () => {
  const theSwitch = (name: string) => screen.findByRole("switch", { name });
  const isOn = async (name: string) =>
    (await theSwitch(name)).getAttribute("aria-checked") === "true";

  it("switch the keys for every app off and on", async () => {
    show(<DesktopCards app={app} />);
    expect(await isOn("Add from any app")).toBe(true);
    screen.getByText("⌃⌘B");
    fireEvent.click(await theSwitch("Add from any app"));
    await waitFor(async () => expect(await isOn("Add from any app")).toBe(false));
    expect(settings.addKeys).toBeNull();
    screen.getByText("⌃⌘B"); // So that everyone knows what they switch on
    fireEvent.click(await theSwitch("Add from any app"));
    await waitFor(async () => expect(await isOn("Add from any app")).toBe(true));
    expect(settings.addKeys).toBe("Control+Command+B");
  });

  it("open the app at login, unless the computer doesn't allow it", async () => {
    show(<DesktopCards app={app} />);
    fireEvent.click(await theSwitch("Open at login"));
    await waitFor(async () => expect(await isOn("Open at login")).toBe(true));
    expect(app.changeSettings).toHaveBeenCalledWith({ opensAtLogin: true });
    cleanup();

    settings = { ...settings, atLogin: "blocked", areAddKeysTaken: true };
    show(<DesktopCards app={app} />);
    expect(await isOn("Open at login")).toBe(false);
    screen.getByText(/^Your computer doesn't allow it/);
    screen.getByText(/^Another app uses these keys already/);
  });
});

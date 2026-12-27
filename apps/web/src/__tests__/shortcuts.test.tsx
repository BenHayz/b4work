import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useEditableText } from "../editor/useEditableText.tsx";
import {
  clearGChord,
  clearInputOpening,
  consumeBufferedInput,
  isInputOpening,
  markInputOpening,
} from "../lib/shortcutState.ts";
import { keyLabels, SHORTCUTS, type ShortcutId, shortcutOf } from "../lib/shortcuts.ts";
import { ShortcutsDialog, useWorkspaceShortcuts } from "../shell/KeyboardShortcuts.tsx";
import { makeBootstrap, makeSpace, show, TODAY } from "./fixtures.tsx";
import { showAt } from "./showAt.tsx";

const MAC = { platform: "MacIntel", userAgent: "Mozilla/5.0 (Macintosh)" };
const WINDOWS = { platform: "Win32", userAgent: "Mozilla/5.0 (Windows NT 10.0)" };

type Options = Parameters<typeof useWorkspaceShortcuts>[0];

/** Listens for the shortcuts on a page with a text field, a check mark and a rich text. */
async function openPage(options: Partial<Options> = {}) {
  const pressed: ShortcutId[] = [];
  const ids = Object.keys(SHORTCUTS) as ShortcutId[];
  const commands = Object.fromEntries(
    ids.map((id) => [id, () => pressed.push(id)]),
  ) as unknown as Options["commands"];
  function Page() {
    useWorkspaceShortcuts({ bootstrap: makeBootstrap(), commands, ...options });
    return (
      <>
        <input aria-label="Title" />
        <input type="checkbox" aria-label="Done" />
        {/* biome-ignore lint/a11y/useSemanticElements: intentionally testing a contentEditable element */}
        <div
          role="textbox"
          tabIndex={0}
          aria-label="Text"
          contentEditable
          suppressContentEditableWarning
        />
      </>
    );
  }
  const { history } = showAt("/pages", <Page />);
  await screen.findByLabelText("Title");
  /** What a key does, pressed on the page or in one of its fields. */
  const press = (key: string, more: KeyboardEventInit & { in?: string } = {}) => {
    const target = more.in ? screen.getByLabelText(more.in) : document.body;
    if (more.in) target.focus();
    fireEvent.keyDown(target, { key, ...more });
    if (more.in) target.blur();
    return pressed.splice(0);
  };
  return { press, where: () => history.location.pathname };
}

afterEach(() => {
  cleanup();
  clearGChord();
  clearInputOpening();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the keys that work on every page", () => {
  it("are the ones that people see", () => {
    const seen = (keys: { platform: string; userAgent: string }) => {
      vi.stubGlobal("navigator", keys);
      return Object.fromEntries(
        (Object.keys(SHORTCUTS) as ShortcutId[]).map((id) => [id, keyLabels(id)]),
      );
    };
    expect(seen(MAC)).toEqual({
      search: ["⌘K", "/"],
      add: ["C"],
      undo: ["⌘Z"],
      redo: ["⌘⇧Z"],
      sidebar: ["⌘\\"],
      help: ["?"],
    });
    expect(seen(WINDOWS)).toEqual({
      search: ["Ctrl+K", "/"],
      add: ["C"],
      undo: ["Ctrl+Z"],
      redo: ["Ctrl+Shift+Z", "Ctrl+Y"],
      sidebar: ["Ctrl+\\"],
      help: ["?"],
    });
  });

  it("use the key that shortcuts have on this computer, and only that one", () => {
    const press = (key: string, more: KeyboardEventInit = {}) =>
      shortcutOf(new KeyboardEvent("keydown", { key, ...more }));
    vi.stubGlobal("navigator", MAC);
    expect(press("k", { metaKey: true })).toBe("search");
    expect(press("K", { metaKey: true })).toBe("search"); // With Caps Lock
    expect(press("k", { ctrlKey: true })).toBeUndefined(); // Deletes the rest of the line on a Mac
    expect(press("y", { metaKey: true })).toBeUndefined();
    vi.stubGlobal("navigator", WINDOWS);
    expect(press("k", { ctrlKey: true })).toBe("search");
    expect(press("k", { metaKey: true })).toBeUndefined();
    expect(press("y", { ctrlKey: true })).toBe("redo");
    expect(press("z", { ctrlKey: true, shiftKey: true })).toBe("redo");
    expect(press("z", { ctrlKey: true, altKey: true })).toBeUndefined();
    expect(press("?", { shiftKey: true })).toBe("help");
    expect(press("c", { ctrlKey: true })).toBeUndefined(); // Copies
  });

  it("don't get in the way of someone who writes", async () => {
    const { press } = await openPage();
    expect(press("c")).toEqual(["add"]);
    for (const field of ["Title", "Text"]) {
      for (const key of ["c", "/", "?", "g"]) expect(press(key, { in: field })).toEqual([]);
      // A text has an undo of its own
      expect(press("z", { in: field, ctrlKey: true })).toEqual([]);
      expect(press("k", { in: field, ctrlKey: true })).toEqual(["search"]);
    }
    // Nobody writes into a check mark
    expect(press("z", { in: "Done", ctrlKey: true })).toEqual(["undo"]);
    expect(press("z", { ctrlKey: true })).toEqual(["undo"]);
    expect(press("z", { ctrlKey: true, repeat: true })).toEqual([]);
  });

  it("do nothing behind a dialog or before the first steps", async () => {
    const { press } = await openPage();
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    document.body.append(dialog);
    try {
      for (const key of ["c", "/", "?"]) expect(press(key)).toEqual([]);
      expect(press("z", { ctrlKey: true })).toEqual([]);
    } finally {
      dialog.remove();
    }
    expect(press("?")).toEqual(["help"]);
    cleanup();
    const newcomer = await openPage({ bootstrap: makeBootstrap({ isFirstRun: true }) });
    expect(newcomer.press("c")).toEqual([]);
  });

  it("close the window that they opened", async () => {
    const open = await openPage({ openWindow: "help" });
    show(<ShortcutsDialog bootstrap={makeBootstrap()} onClose={() => {}} />);
    expect(open.press("?")).toEqual(["help"]);
    expect(open.press("c")).toEqual([]);
    expect(open.press("k", { ctrlKey: true })).toEqual([]);
  });

  it("suppress one-key shortcuts while search or an editor is opening, and capture early letters", async () => {
    const { press, where } = await openPage();

    // Without key capture, plain shortcuts and G chords are still suppressed while opening
    const guardToken = markInputOpening({ timeoutMs: 500 });
    expect(isInputOpening()).toBe(true);
    expect(press("c")).toEqual([]);
    expect(press("/")).toEqual([]);
    expect(press("?")).toEqual([]);
    press("g");
    press("t");
    expect(where()).toBe("/pages");
    // Modifier search shortcut (Ctrl/⌘K) still passes through so it can toggle/cancel
    expect(press("k", { ctrlKey: true })).toEqual(["search"]);
    // Clearing with an unrelated token does not drop the active guard
    clearInputOpening(guardToken + 99);
    expect(isInputOpening()).toBe(true);
    clearInputOpening(guardToken);
    expect(isInputOpening()).toBe(false);
    expect(press("c")).toEqual(["add"]);

    // With key capture, letters typed before the target input mounts are buffered verbatim
    const onCancel = vi.fn();
    const captureToken = markInputOpening({ captureKeys: true, onCancel });
    for (const ch of "call the bank") {
      expect(press(ch)).toEqual([]);
    }
    expect(press("Backspace")).toEqual([]);
    expect(press("k")).toEqual([]);
    expect(where()).toBe("/pages");
    expect(consumeBufferedInput(captureToken)).toBe("call the bank");
    expect(isInputOpening()).toBe(false);

    // Escape cancels a pending open cleanly
    markInputOpening({ captureKeys: true, onCancel });
    expect(press("Escape")).toEqual([]);
    expect(onCancel).toHaveBeenCalledOnce();
    expect(isInputOpening()).toBe(false);

    // Safety timeout prevents shortcuts from ever getting stuck
    vi.useFakeTimers();
    markInputOpening({ timeoutMs: 250 });
    expect(isInputOpening()).toBe(true);
    vi.advanceTimersByTime(300);
    expect(isInputOpening()).toBe(false);
  });

  it("keeps letters typed right after clicking into editable text out of page shortcuts", async () => {
    const pressed: ShortcutId[] = [];
    const ids = Object.keys(SHORTCUTS) as ShortcutId[];
    const commands = Object.fromEntries(
      ids.map((id) => [id, () => pressed.push(id)]),
    ) as unknown as Options["commands"];

    function NotePage() {
      const [value, setValue] = useState("");
      useWorkspaceShortcuts({ bootstrap: makeBootstrap(), commands });
      const { text } = useEditableText({
        label: "Daily log",
        value,
        onChange: setValue,
        placeholder: "Write notes…",
        startLabel: "Write in the daily log",
        editLabel: "Edit the daily log",
        todayKey: TODAY,
      });
      return (
        <div>
          {text}
          <output data-testid="saved-text">{value}</output>
        </div>
      );
    }

    showAt("/today", <NotePage />);
    const startButton = await screen.findByRole("button", { name: "Write in the daily log" });
    fireEvent.click(startButton);
    // Immediately type while the editor chunk is still loading: `c` must not trigger "add"
    for (const ch of "call the bank") {
      fireEvent.keyDown(document.activeElement ?? document.body, { key: ch });
    }
    expect(pressed).toEqual([]);

    await waitFor(() => {
      expect(screen.getByTestId("saved-text").textContent).toBe("call the bank");
    });
    expect(pressed).toEqual([]);
  });
});

describe("G and another key", () => {
  it("goes to a place", async () => {
    const spaces = [makeSpace("garden", "Garden"), makeSpace("work", "Work")];
    const { press, where } = await openPage({ bootstrap: makeBootstrap({ spaces }) });
    const go = async (key: string, to: string) => {
      press("g");
      expect(press(key)).toEqual([]);
      await waitFor(() => expect(where()).toBe(to));
    };
    await go("t", "/today");
    await go("r", "/review");
    // Not a new item
    await go("c", "/calendar");
    await go("2", "/s/work");
    await go("m", "/settings/modules");
    press("g");
    press("q");
    expect(where()).toBe("/settings/modules");
    // It is over then
    expect(press("c")).toEqual(["add"]);
  });

  it("only goes to what is switched on", async () => {
    const { modules } = makeBootstrap();
    const bootstrap = makeBootstrap({
      modules: modules.map((module) => ({ ...module, effectiveEnabled: false })),
    });
    const { press, where } = await openPage({ bootstrap });
    for (const key of ["t", "r", "c", "1"]) {
      press("g");
      expect(press(key)).toEqual([]);
    }
    expect(where()).toBe("/pages");
  });
});

describe("the window with all shortcuts", () => {
  it("only shows what does something in this workspace", () => {
    const { modules } = makeBootstrap();
    const groups = () =>
      Object.fromEntries(
        screen
          .getAllByRole("heading", { level: 3 })
          .map((heading) => [
            heading.textContent,
            [...(heading.parentElement?.querySelectorAll("dt") ?? [])].map((dt) => dt.textContent),
          ]),
      );
    show(
      <ShortcutsDialog
        bootstrap={makeBootstrap({
          modules: modules.map((module) => ({
            ...module,
            effectiveEnabled: module.manifest.id === "intake",
          })),
        })}
        onClose={() => {}}
      />,
    );
    expect(Object.keys(groups())).toEqual(["Anywhere", "In a list, or with an item open", "Go to"]);
    expect(groups()["Go to"]).toEqual(["Intake", "Views", "Settings", "History", "Modules"]);
    expect(groups()["In a list, or with an item open"]).not.toContain("Focus on it for 25 minutes");

    cleanup();
    show(
      <ShortcutsDialog
        bootstrap={makeBootstrap({ spaces: [makeSpace("garden", "Garden")] })}
        onClose={() => {}}
      />,
    );
    expect(groups()["Go to"]).toContain("A Space, in the order of the sidebar");
    expect(groups()["Go to"]).toContain("Weekly review");
    expect(groups()["On Today"]).toContain("Pick items for the day");
    expect(groups()["On a page"]).toContain("Leave the text editor");
  });

  it("closes once, with its button", async () => {
    const onClose = vi.fn();
    const { unmount } = show(<ShortcutsDialog bootstrap={makeBootstrap()} onClose={onClose} />);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    unmount();
    expect(onClose).toHaveBeenCalledOnce();
  });
});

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
import {
  keyLabels,
  matchesShortcut,
  plainShortcutKey,
  resolveShortcutKey,
  SHORTCUTS,
  type ShortcutId,
  shortcutOf,
} from "../lib/shortcuts.ts";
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
      sidebar: ["⌘\\", "⌘B"],
      help: ["?"],
    });
    expect(seen(WINDOWS)).toEqual({
      search: ["Ctrl+K", "/"],
      add: ["C"],
      undo: ["Ctrl+Z"],
      redo: ["Ctrl+Shift+Z", "Ctrl+Y"],
      sidebar: ["Ctrl+\\", "Ctrl+B"],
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
    expect(groups()["Go to"]).toEqual([
      "Intake",
      "Views",
      "Settings",
      "History",
      "Help",
      "Modules",
    ]);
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
    expect(groups()["On a page"]).toContain("Find and replace in text");
    expect(groups()["On a page"]).toContain("Bold");
    expect(groups()["On a page"]).toContain("Leave the text editor");

    // Secondary shortcuts for Today, Calendar, and Sidebar are documented clearly
    vi.stubGlobal("navigator", MAC);
    cleanup();
    show(<ShortcutsDialog bootstrap={makeBootstrap()} onClose={() => {}} />);
    const keysFor = (description: string) =>
      [...(screen.getByText(description).nextElementSibling?.querySelectorAll("kbd") ?? [])].map(
        (el) => el.textContent,
      );
    expect(keysFor("Find and replace in text")).toEqual(["⌘F"]);
    expect(keysFor("Show or hide the sidebar")).toEqual(["⌘\\", "⌘B"]);
    expect(keysFor("Previous or next day")).toEqual(["[", "]", "⇧←", "⇧→"]);
    expect(keysFor("Previous or next month or week")).toEqual(["[", "]", "PgUp", "PgDn"]);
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

describe("international keyboard layouts (#112)", () => {
  const keyEvent = (key: string, more: KeyboardEventInit = {}) =>
    new KeyboardEvent("keydown", { key, ...more });

  it("US QWERTY: keeps all shortcuts working while ignoring Option/Shift misfires", async () => {
    vi.stubGlobal("navigator", MAC);
    expect(shortcutOf(keyEvent("k", { code: "KeyK", metaKey: true }))).toBe("search");
    expect(shortcutOf(keyEvent("/", { code: "Slash" }))).toBe("search");
    expect(shortcutOf(keyEvent("c", { code: "KeyC" }))).toBe("add");
    expect(shortcutOf(keyEvent("z", { code: "KeyZ", metaKey: true }))).toBe("undo");
    expect(shortcutOf(keyEvent("Z", { code: "KeyZ", metaKey: true, shiftKey: true }))).toBe("redo");
    expect(shortcutOf(keyEvent("\\", { code: "Backslash", metaKey: true }))).toBe("sidebar");
    expect(shortcutOf(keyEvent("b", { code: "KeyB", metaKey: true }))).toBe("sidebar");
    expect(shortcutOf(keyEvent("?", { code: "Slash", shiftKey: true }))).toBe("help");

    // Option/Shift variants that produce different characters must never misfire
    expect(shortcutOf(keyEvent("ç", { code: "KeyC", altKey: true }))).toBeUndefined();
    expect(plainShortcutKey(keyEvent("©", { code: "KeyG", altKey: true }))).toBeUndefined();
    expect(matchesShortcut(keyEvent("“", { code: "BracketLeft", altKey: true }), "[")).toBe(false);
    expect(matchesShortcut(keyEvent("{", { code: "BracketLeft", shiftKey: true }), "[")).toBe(
      false,
    );
    expect(
      shortcutOf(keyEvent("|", { code: "Backslash", metaKey: true, shiftKey: true })),
    ).toBeUndefined();
    expect(
      shortcutOf(keyEvent("«", { code: "Backslash", metaKey: true, altKey: true })),
    ).toBeUndefined();

    // ⌘B toggles sidebar outside text fields (including on checkboxes), but yields inside editors for Bold
    const { press } = await openPage();
    expect(press("b", { code: "KeyB", metaKey: true })).toEqual(["sidebar"]);
    expect(press("b", { code: "KeyB", metaKey: true, in: "Done" })).toEqual(["sidebar"]);
    expect(press("b", { code: "KeyB", metaKey: true, in: "Title" })).toEqual([]);
    expect(press("b", { code: "KeyB", metaKey: true, in: "Text" })).toEqual([]);
    // ⌘\ still toggles sidebar even while editing text
    expect(press("\\", { code: "Backslash", metaKey: true, in: "Text" })).toEqual(["sidebar"]);
  });

  it("German QWERTZ (Mac & Windows): Option/AltGr [, ], \\ work and Y/Z follow the printed letter", async () => {
    vi.stubGlobal("navigator", MAC);
    // ⌥5 -> [, ⌥6 -> ], ⌘⌥⇧7 -> ⌘\, ⌘B -> sidebar
    expect(matchesShortcut(keyEvent("[", { code: "Digit5", altKey: true }), "[")).toBe(true);
    expect(matchesShortcut(keyEvent("]", { code: "Digit6", altKey: true }), "]")).toBe(true);
    expect(
      shortcutOf(keyEvent("\\", { code: "Digit7", metaKey: true, altKey: true, shiftKey: true })),
    ).toBe("sidebar");
    expect(shortcutOf(keyEvent("b", { code: "KeyB", metaKey: true }))).toBe("sidebar");
    expect(shortcutOf(keyEvent("/", { code: "Digit7", shiftKey: true }))).toBe("search");
    expect(shortcutOf(keyEvent("?", { code: "Minus", shiftKey: true }))).toBe("help");

    // Z (physical KeyY) is Undo, Y (physical KeyZ) is NOT Undo
    expect(plainShortcutKey(keyEvent("z", { code: "KeyY" }))).toBe("z");
    expect(plainShortcutKey(keyEvent("y", { code: "KeyZ" }))).toBe("y");
    expect(shortcutOf(keyEvent("z", { code: "KeyY", metaKey: true }))).toBe("undo");
    expect(shortcutOf(keyEvent("y", { code: "KeyZ", metaKey: true }))).toBeUndefined();

    // German letters/symbols sitting on physical US bracket/backslash keys must NOT fire [, ], \
    expect(matchesShortcut(keyEvent("ü", { code: "BracketLeft" }), "[")).toBe(false);
    expect(matchesShortcut(keyEvent("+", { code: "BracketRight" }), "]")).toBe(false);
    expect(shortcutOf(keyEvent("#", { code: "Backslash", metaKey: true }))).toBeUndefined();
    expect(plainShortcutKey(keyEvent("Dead", { code: "Backquote" }))).toBeUndefined();

    // Windows German: AltGr is reported as Ctrl+Alt; 8/9 give [ and ], ß gives \
    vi.stubGlobal("navigator", WINDOWS);
    expect(
      matchesShortcut(keyEvent("[", { code: "Digit8", ctrlKey: true, altKey: true }), "["),
    ).toBe(true);
    expect(
      matchesShortcut(keyEvent("]", { code: "Digit9", ctrlKey: true, altKey: true }), "]"),
    ).toBe(true);
    expect(shortcutOf(keyEvent("z", { code: "KeyY", ctrlKey: true }))).toBe("undo");
    expect(shortcutOf(keyEvent("y", { code: "KeyZ", ctrlKey: true }))).toBe("redo");
    expect(
      shortcutOf(keyEvent("€", { code: "KeyE", ctrlKey: true, altKey: true })),
    ).toBeUndefined();
    expect(
      plainShortcutKey(keyEvent("€", { code: "KeyE", ctrlKey: true, altKey: true })),
    ).toBeUndefined();

    // Windows Ctrl+AltGr+\ toggles sidebar outside text fields, but yields inside text inputs so users can type "\"
    const { press } = await openPage();
    expect(press("\\", { code: "Minus", ctrlKey: true, altKey: true })).toEqual(["sidebar"]);
    expect(press("\\", { code: "Minus", ctrlKey: true, altKey: true, in: "Title" })).toEqual([]);
    expect(press("\\", { code: "Minus", ctrlKey: true, altKey: true, in: "Text" })).toEqual([]);
    expect(press("b", { code: "KeyB", ctrlKey: true })).toEqual(["sidebar"]);
    expect(press("b", { code: "KeyB", ctrlKey: true, in: "Text" })).toEqual([]);
  });

  it("French AZERTY (Mac & Windows): Option+Shift [, ], \\, shifted digits, and AZERTY letters work", async () => {
    vi.stubGlobal("navigator", MAC);
    // ⌥⇧5 -> [, ⌥⇧° -> ], ⌘⌥⇧. -> ⌘\
    expect(
      matchesShortcut(keyEvent("[", { code: "Digit5", altKey: true, shiftKey: true }), "["),
    ).toBe(true);
    expect(
      matchesShortcut(keyEvent("]", { code: "Minus", altKey: true, shiftKey: true }), "]"),
    ).toBe(true);
    expect(
      shortcutOf(keyEvent("\\", { code: "Slash", metaKey: true, altKey: true, shiftKey: true })),
    ).toBe("sidebar");
    // "?" sits on physical KeyM with Shift on AZERTY — must trigger help, never "m"
    expect(shortcutOf(keyEvent("?", { code: "KeyM", shiftKey: true }))).toBe("help");
    expect(plainShortcutKey(keyEvent("?", { code: "KeyM", shiftKey: true }))).toBe("?");
    expect(shortcutOf(keyEvent("/", { code: "Period", shiftKey: true }))).toBe("search");

    // Letters follow what is printed on the key (A/Q/Z/W/M)
    expect(plainShortcutKey(keyEvent("a", { code: "KeyQ" }))).toBe("a");
    expect(plainShortcutKey(keyEvent("q", { code: "KeyA" }))).toBe("q");
    expect(plainShortcutKey(keyEvent("z", { code: "KeyW" }))).toBe("z");
    expect(plainShortcutKey(keyEvent("w", { code: "KeyZ" }))).toBe("w");
    expect(plainShortcutKey(keyEvent("m", { code: "Semicolon" }))).toBe("m");
    expect(shortcutOf(keyEvent("z", { code: "KeyW", metaKey: true }))).toBe("undo");
    expect(shortcutOf(keyEvent("w", { code: "KeyZ", metaKey: true }))).toBeUndefined();

    // Shifted digits 1-4 work; unshifted symbols/accents (&, é, ", ') do not
    for (const digit of ["1", "2", "3", "4", "0"]) {
      expect(plainShortcutKey(keyEvent(digit, { code: `Digit${digit}`, shiftKey: true }))).toBe(
        digit,
      );
    }
    expect(plainShortcutKey(keyEvent("&", { code: "Digit1" }))).toBe("&");
    expect(plainShortcutKey(keyEvent("é", { code: "Digit2" }))).toBeUndefined();

    // G + A (KeyQ), G + M (Semicolon), and G + Shift+2 navigate to the right places
    const spaces = [makeSpace("garden", "Garden"), makeSpace("work", "Work")];
    const { press, where } = await openPage({ bootstrap: makeBootstrap({ spaces }) });
    press("g", { code: "KeyG" });
    press("a", { code: "KeyQ" });
    await waitFor(() => expect(where()).toBe("/agents"));
    press("g", { code: "KeyG" });
    press("m", { code: "Semicolon" });
    await waitFor(() => expect(where()).toBe("/settings/modules"));
    press("g", { code: "KeyG" });
    press("2", { code: "Digit2", shiftKey: true });
    await waitFor(() => expect(where()).toBe("/s/work"));

    // Windows French AltGr+5 -> [, AltGr+) -> ], Ctrl+AltGr+8 -> sidebar
    vi.stubGlobal("navigator", WINDOWS);
    expect(
      matchesShortcut(keyEvent("[", { code: "Digit5", ctrlKey: true, altKey: true }), "["),
    ).toBe(true);
    expect(
      matchesShortcut(keyEvent("]", { code: "Minus", ctrlKey: true, altKey: true }), "]"),
    ).toBe(true);
    expect(shortcutOf(keyEvent("\\", { code: "Digit8", ctrlKey: true, altKey: true }))).toBe(
      "sidebar",
    );
  });

  it("Swedish, Spanish, and Linux AltGraph keyboards produce [, ], and \\ cleanly", () => {
    vi.stubGlobal("navigator", MAC);
    // Swedish/Danish/Norwegian: ⌥8 -> [, ⌥9 -> ], ⌘⌥⇧7 -> ⌘\
    expect(matchesShortcut(keyEvent("[", { code: "Digit8", altKey: true }), "[")).toBe(true);
    expect(matchesShortcut(keyEvent("]", { code: "Digit9", altKey: true }), "]")).toBe(true);
    expect(
      shortcutOf(keyEvent("\\", { code: "Digit7", metaKey: true, altKey: true, shiftKey: true })),
    ).toBe("sidebar");
    // Spanish: ⌘⌥º -> ⌘\
    expect(shortcutOf(keyEvent("\\", { code: "Backquote", metaKey: true, altKey: true }))).toBe(
      "sidebar",
    );

    // Linux X11/Wayland AltGraph (getModifierState("AltGraph") without ctrlKey/altKey)
    vi.stubGlobal("navigator", { platform: "Linux x86_64", userAgent: "Mozilla/5.0 (X11; Linux)" });
    const altGr = (key: string, more: KeyboardEventInit = {}) => ({
      key,
      code: more.code ?? "",
      metaKey: Boolean(more.metaKey),
      ctrlKey: Boolean(more.ctrlKey),
      altKey: Boolean(more.altKey),
      shiftKey: Boolean(more.shiftKey),
      getModifierState: (mod: string) => mod === "AltGraph",
    });
    expect(matchesShortcut(altGr("[", { code: "Digit8" }), "[")).toBe(true);
    expect(matchesShortcut(altGr("]", { code: "Digit9" }), "]")).toBe(true);
    expect(shortcutOf(altGr("\\", { code: "Minus", ctrlKey: true }))).toBe("sidebar");
    // AltGraph on an ordinary letter (e.g. € on E) is still ignored
    expect(plainShortcutKey(altGr("€", { code: "KeyE" }))).toBeUndefined();
  });

  it("Russian (Mac & Windows/Linux): plain letters, G chords, modifiers, and brackets all work", async () => {
    const spaces = [makeSpace("garden", "Garden"), makeSpace("work", "Work")];

    // Windows / Linux Russian: browsers send Cyrillic characters even with Ctrl held
    vi.stubGlobal("navigator", WINDOWS);
    expect(shortcutOf(keyEvent("с", { code: "KeyC" }))).toBe("add");
    expect(plainShortcutKey(keyEvent("о", { code: "KeyJ" }))).toBe("j");
    expect(plainShortcutKey(keyEvent("л", { code: "KeyK" }))).toBe("k");
    expect(plainShortcutKey(keyEvent("ч", { code: "KeyX" }))).toBe("x");
    expect(plainShortcutKey(keyEvent("у", { code: "KeyE" }))).toBe("e");
    expect(shortcutOf(keyEvent("л", { code: "KeyK", ctrlKey: true }))).toBe("search");
    expect(shortcutOf(keyEvent("я", { code: "KeyZ", ctrlKey: true }))).toBe("undo");
    expect(shortcutOf(keyEvent("Я", { code: "KeyZ", ctrlKey: true, shiftKey: true }))).toBe("redo");
    expect(shortcutOf(keyEvent("н", { code: "KeyY", ctrlKey: true }))).toBe("redo");
    expect(shortcutOf(keyEvent("и", { code: "KeyB", ctrlKey: true }))).toBe("sidebar");
    expect(shortcutOf(keyEvent("\\", { code: "Backslash", ctrlKey: true }))).toBe("sidebar");
    expect(shortcutOf(keyEvent("ё", { code: "Backslash", ctrlKey: true }))).toBe("sidebar");
    expect(resolveShortcutKey(keyEvent("ы", { code: "KeyS", ctrlKey: true }))).toBe("s");
    expect(matchesShortcut(keyEvent("х", { code: "BracketLeft" }), "[")).toBe(true);
    expect(matchesShortcut(keyEvent("ъ", { code: "BracketRight" }), "]")).toBe(true);
    expect(matchesShortcut(keyEvent("Х", { code: "BracketLeft", shiftKey: true }), "[")).toBe(
      false,
    );
    expect(shortcutOf(keyEvent("?", { code: "Digit7", shiftKey: true }))).toBe("help");
    expect(shortcutOf(keyEvent("/", { code: "Backslash", shiftKey: true }))).toBe("search");

    // End-to-end Russian workspace shortcuts & G chords
    const winPage = await openPage({ bootstrap: makeBootstrap({ spaces }) });
    expect(winPage.press("с", { code: "KeyC" })).toEqual(["add"]);
    expect(winPage.press("л", { code: "KeyK", ctrlKey: true })).toEqual(["search"]);
    expect(winPage.press("я", { code: "KeyZ", ctrlKey: true })).toEqual(["undo"]);
    expect(winPage.press("Я", { code: "KeyZ", ctrlKey: true, shiftKey: true })).toEqual(["redo"]);
    expect(winPage.press("и", { code: "KeyB", ctrlKey: true })).toEqual(["sidebar"]);
    // G + T (п + е) -> /today, G + C (п + с) -> /calendar (not Add), G + 2 -> /s/work
    winPage.press("п", { code: "KeyG" });
    expect(winPage.press("е", { code: "KeyT" })).toEqual([]);
    await waitFor(() => expect(winPage.where()).toBe("/today"));
    winPage.press("п", { code: "KeyG" });
    expect(winPage.press("с", { code: "KeyC" })).toEqual([]);
    await waitFor(() => expect(winPage.where()).toBe("/calendar"));
    winPage.press("п", { code: "KeyG" });
    expect(winPage.press("2", { code: "Digit2" })).toEqual([]);
    await waitFor(() => expect(winPage.where()).toBe("/s/work"));
    cleanup();

    // macOS Russian: plain letters send Cyrillic; ⌘ shortcuts may send Latin or Cyrillic
    vi.stubGlobal("navigator", MAC);
    expect(shortcutOf(keyEvent("с", { code: "KeyC" }))).toBe("add");
    expect(shortcutOf(keyEvent("k", { code: "KeyK", metaKey: true }))).toBe("search");
    expect(shortcutOf(keyEvent("л", { code: "KeyK", metaKey: true }))).toBe("search");
    expect(shortcutOf(keyEvent("z", { code: "KeyZ", metaKey: true }))).toBe("undo");
    expect(shortcutOf(keyEvent("ё", { code: "Backslash", metaKey: true }))).toBe("sidebar");
    expect(shortcutOf(keyEvent("и", { code: "KeyB", metaKey: true }))).toBe("sidebar");
  });

  it("Greek, Hebrew, and Arabic layouts fall back to physical keys cleanly", async () => {
    vi.stubGlobal("navigator", WINDOWS);
    // Greek
    expect(shortcutOf(keyEvent("ψ", { code: "KeyC" }))).toBe("add");
    expect(shortcutOf(keyEvent("ζ", { code: "KeyZ", ctrlKey: true }))).toBe("undo");
    // Hebrew
    expect(shortcutOf(keyEvent("ב", { code: "KeyC" }))).toBe("add");
    expect(shortcutOf(keyEvent("ל", { code: "KeyK", ctrlKey: true }))).toBe("search");
    // Arabic (including two-character key "لا" on KeyB, non-Latin brackets, and Arabic-Indic digits)
    expect(shortcutOf(keyEvent("ؤ", { code: "KeyC" }))).toBe("add");
    expect(shortcutOf(keyEvent("لا", { code: "KeyB", ctrlKey: true }))).toBe("sidebar");
    expect(matchesShortcut(keyEvent("ج", { code: "BracketLeft" }), "[")).toBe(true);
    expect(matchesShortcut(keyEvent("د", { code: "BracketRight" }), "]")).toBe(true);
    expect(shortcutOf(keyEvent("ذ", { code: "Backslash", ctrlKey: true }))).toBe("sidebar");
    expect(plainShortcutKey(keyEvent("١", { code: "Digit1" }))).toBe("1");

    const { press, where } = await openPage();
    // Greek G + T (γ + τ)
    press("γ", { code: "KeyG" });
    press("τ", { code: "KeyT" });
    await waitFor(() => expect(where()).toBe("/today"));
    // Hebrew G + C (ע + ב)
    press("ע", { code: "KeyG" });
    press("ב", { code: "KeyC" });
    await waitFor(() => expect(where()).toBe("/calendar"));
  });
});

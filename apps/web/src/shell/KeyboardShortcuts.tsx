import type { BootstrapPayload, ModuleId } from "@b4work/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import { isModuleOn } from "../lib/modules.ts";
import { listPlaces } from "../lib/places.ts";
import { shortcutLabel } from "../lib/platform.ts";
import {
  acquireShortcutFieldGuard,
  armGChord,
  clearGChord,
  isEditableElement,
  isFieldGoneSuppressed,
  isGChordActive,
  isModalOrDialogOpen,
  isModifierKey,
  isTextEditableElement,
  markChordEventConsumed,
} from "../lib/shortcutState.ts";
import {
  isPlainShortcutEvent,
  keyLabels,
  plainShortcutKey,
  SHORTCUTS,
  type ShortcutId,
  shortcutOf,
  yieldsToTextEditor,
} from "../lib/shortcuts.ts";
import { Dialog } from "../ui/Dialog.tsx";
import { Key } from "../ui/Key.tsx";
import { isModalOpen } from "../ui/useModal.ts";

/** Listens for the keys that work on every page, and for G with the key of a place after it. */
export function useWorkspaceShortcuts(options: {
  bootstrap: BootstrapPayload;
  /** What each of the shortcuts does. */
  commands: Record<ShortcutId, () => void>;
  /** The window that is open right now. Its own shortcut closes it. */
  openWindow?: ShortcutId;
}) {
  const navigate = useNavigate();
  const latest = useRef(options);
  latest.current = options;

  useEffect(() => {
    const releaseGuard = acquireShortcutFieldGuard();
    const onKeyDown = (event: KeyboardEvent) => {
      const { bootstrap, commands, openWindow } = latest.current;
      // Before the first steps, there is nowhere to go
      if (bootstrap.isFirstRun || event.defaultPrevented || event.isComposing) return;

      const isPlain = isPlainShortcutEvent(event);
      if (isPlain && (isEditableElement(event.target) || isFieldGoneSuppressed(event))) return;

      const plainKey = plainShortcutKey(event);
      // The second key after G. Lists have the same letters for other things.
      if (isGChordActive()) {
        if (plainKey && /^[a-z0-9]$/.test(plainKey) && !isModalOrDialogOpen()) {
          clearGChord();
          markChordEventConsumed(event);
          const key = plainKey.toUpperCase();
          const place = listPlaces(bootstrap).find((each) => each.key === key);
          if (!place) return;
          event.preventDefault();
          void navigate({ to: place.path, search: place.search });
          return;
        }
        if (!isModifierKey(event.key)) {
          clearGChord();
        }
      }

      const pressed = shortcutOf(event);
      if (!pressed) {
        if (plainKey === "g" && !isModalOrDialogOpen()) armGChord();
        return;
      }
      // Text inputs keep their own undo/bold/AltGr-\ keys
      if (yieldsToTextEditor(pressed, event) && isTextEditableElement(event.target)) return;
      // Nothing happens behind a dialog. The search opens from anywhere else, also from a menu.
      const opensAnywhere = pressed === "search" && !isPlain;
      if (opensAnywhere) event.preventDefault(); // Some browsers search the web with these keys
      const isCovered = opensAnywhere ? isModalOpen() : isModalOrDialogOpen();
      if (event.repeat || (isCovered && pressed !== openWindow)) return;
      event.preventDefault();
      clearGChord();
      commands[pressed]();
    };

    window.addEventListener("keydown", onKeyDown);
    return () => {
      clearGChord();
      window.removeEventListener("keydown", onKeyDown);
      releaseGuard();
    };
  }, [navigate]);
}

interface Shortcut {
  /** Each of these does it, or its part of it: "[" goes back and "]" goes forward. */
  keys: string[];
  /** A second pair of keys that works without Option/AltGr on any keyboard. */
  altKeys?: string[];
  /** Pressed before `keys`, such as `Esc` then `Tab`. */
  first?: string;
  does: string;
  /** Only works while this module is on. */
  module?: ModuleId;
}

interface ShortcutGroup {
  title: string;
  /** Pressed before each of the others. */
  first?: string;
  shortcuts: Shortcut[];
}

function shortcutGroups(bootstrap: BootstrapPayload): ShortcutGroup[] {
  const everywhere = Object.keys(SHORTCUTS) as ShortcutId[];
  const groups: ShortcutGroup[] = [
    {
      title: "Anywhere",
      shortcuts: [
        ...everywhere.map((id) => ({ keys: keyLabels(id), does: SHORTCUTS[id].does })),
        { keys: ["Esc"], does: "Close what is open" },
      ],
    },
    {
      title: "In a list, or with an item open",
      shortcuts: [
        { keys: ["J", "K"], does: "Next or previous item" },
        { keys: ["Enter", "O"], does: "Open the item" },
        { keys: ["X"], does: "Mark it as done" },
        { keys: ["Space"], does: "Select it" },
        { keys: ["T"], does: "Plan it for today" },
        { keys: ["M"], does: "Plan it for tomorrow" },
        { keys: ["L"], does: "Move it to Later" },
        { keys: ["E"], does: "Archive it" },
        { keys: ["1", "2", "3", "4"], does: "Priority, from urgent to low" },
        { keys: ["0"], does: "No priority" },
        { keys: ["F"], does: "Focus on it for 25 minutes", module: "today" },
      ],
    },
    {
      title: "Go to",
      first: "G",
      shortcuts: listPlaces(bootstrap).flatMap(({ key, name, sidebar }) => {
        if (!key) return [];
        if (sidebar !== "spaces") return [{ keys: [key], does: name }];
        return key === "1" ? [{ keys: ["1–9"], does: "A Space, in the order of the sidebar" }] : [];
      }),
    },
    {
      title: "On Today",
      shortcuts: [
        {
          keys: ["[", "]"],
          altKeys: ["⇧←", "⇧→"],
          does: "Previous or next day",
          module: "today",
        },
        { keys: ["P"], does: "Pick items for the day", module: "today" },
        { keys: ["D"], does: "Morning, afternoon, evening or any time", module: "today" },
        { keys: ["Y"], does: "Copy the item as a prompt for an agent", module: "today" },
      ],
    },
    {
      title: "In the calendar",
      shortcuts: [
        {
          keys: ["[", "]"],
          altKeys: ["PgUp", "PgDn"],
          does: "Previous or next month or week",
          module: "calendar",
        },
        { keys: ["T"], does: "Back to today", module: "calendar" },
        { keys: ["P"], does: "Show items without a day", module: "calendar" },
        { keys: ["←", "→", "↑", "↓"], does: "Go from item to item", module: "calendar" },
        { keys: ["⇧←", "⇧→"], does: "Move the item by a day", module: "calendar" },
        { keys: ["⇧↑", "⇧↓"], does: "Move it by a week", module: "calendar" },
      ],
    },
    {
      title: "On a page",
      shortcuts: [
        { keys: [shortcutLabel("F")], does: "Find and replace in text", module: "pages" },
        { keys: [shortcutLabel("S")], does: "Save this version", module: "pages" },
        { keys: [shortcutLabel("B")], does: "Bold", module: "pages" },
        { keys: [shortcutLabel("I")], does: "Italic", module: "pages" },
        { keys: [shortcutLabel("K")], does: "Add or edit a link", module: "pages" },
        { keys: ["[["], does: "Link to a page", module: "pages" },
        { keys: [shortcutLabel("↵")], does: "Tick a checkbox", module: "pages" },
        { first: "Esc", keys: ["Tab"], does: "Leave the text editor", module: "pages" },
      ],
    },
  ];
  return groups
    .map((group) => ({
      ...group,
      shortcuts: group.shortcuts.filter(({ module }) => !module || isModuleOn(bootstrap, module)),
    }))
    .filter(({ shortcuts }) => shortcuts.length > 0);
}

export function ShortcutsDialog(props: { bootstrap: BootstrapPayload; onClose: () => void }) {
  return (
    <Dialog title="Keyboard shortcuts" closeLabel="Close" wide onClose={props.onClose}>
      <div className="gap-x-8 pt-1 sm:columns-2">
        {shortcutGroups(props.bootstrap).map(({ title, first, shortcuts }) => (
          <section key={title} className="mb-5 break-inside-avoid">
            <h3 className="mb-1 font-medium text-ink-primary">{title}</h3>
            <dl className="divide-y divide-border-subtle">
              {shortcuts.map(({ keys, altKeys, first: shortcutFirst, does }) => {
                const prefix = shortcutFirst ?? first;
                return (
                  <div key={does} className="flex items-center justify-between gap-3 py-1">
                    <dt className="leading-snug">{does}</dt>
                    <dd className="flex shrink-0 flex-wrap items-center justify-end gap-1 text-xs">
                      {prefix && (
                        <>
                          <Key>{prefix}</Key> then
                        </>
                      )}
                      {keys.map((key) => (
                        <Key key={key}>{key}</Key>
                      ))}
                      {altKeys && (
                        <>
                          <span className="text-ink-muted">or</span>
                          {altKeys.map((key) => (
                            <Key key={key}>{key}</Key>
                          ))}
                        </>
                      )}
                    </dd>
                  </div>
                );
              })}
            </dl>
          </section>
        ))}
      </div>
    </Dialog>
  );
}

import type { Item } from "@b4work/contracts";
import type { Editor } from "@tiptap/core";
import { useEditorState } from "@tiptap/react";
import {
  Bold,
  Code,
  Image,
  Italic,
  Link,
  List,
  ListOrdered,
  ListTodo,
  type LucideIcon,
  Maximize2,
  MessageSquareQuote,
  Plus,
  SquareArrowOutUpRight,
  Strikethrough,
  Table,
} from "lucide-react";
import { type KeyboardEvent, type ReactNode, useEffect, useLayoutEffect, useRef } from "react";
import { shortcutLabel } from "../lib/platform.ts";
import { TOOL_BUTTON } from "../ui/buttonStyles.ts";
import { Menu, type MenuEntry, type MenuGroup } from "../ui/Menu.tsx";
import type { Block } from "./blocks.ts";
import { CALLOUT_NAMES, currentCallout, removeCallout, setCallout } from "./callouts.ts";
import { linkAtCursor } from "./links.ts";
import { type CurrentLine, countTicked, currentChecklistLine } from "./lists.ts";
import { CALLOUT_KINDS } from "./markdown/document.ts";
import { canOpenPicture, selectedPicture } from "./pictures.ts";
import { alignColumns, type ColumnAlign, columnAlign, deleteFromTable } from "./tables.ts";

const HEADING_LEVELS = [1, 2, 3, 4, 5, 6] as const;

/** What the toolbar has to know about the text at the cursor. */
function lookAt(editor: Editor, linkedItems?: ReadonlyMap<string, Item | null | undefined>) {
  const { state } = editor;
  const { type } = state.selection.$from.parent;
  const line = currentChecklistLine(state);
  const picture = selectedPicture(state);
  return {
    level: HEADING_LEVELS.find((level) => editor.isActive("heading", { level })) ?? null,
    isBold: editor.isActive("bold"),
    isItalic: editor.isActive("italic"),
    isStruck: editor.isActive("strike"),
    isCode: editor.isActive("code"),
    isLink: linkAtCursor(editor) !== null,
    isBullets: editor.isActive("bulletList"),
    isNumbers: editor.isActive("orderedList"),
    isChecklist: editor.isActive("taskList"),
    /** Code, and the title of a callout */
    isPlainText: Boolean(type.spec.code) || type.name === "calloutTitle",
    isInTable: editor.isActive("table"),
    align: columnAlign(editor),
    callout: currentCallout(state),
    hasPicture: picture !== null,
    canOpenPicture: picture !== null && canOpenPicture(picture.address),
    canMakeItem: Boolean(line?.text && !line.hasItem),
    ...countTicked(state.doc, linkedItems),
  };
}

export function Toolbar(props: {
  editor: Editor;
  blocks: readonly Block[];
  templates: readonly Block[];
  linkedItems?: ReadonlyMap<string, Item | null | undefined>;
  onEditLink: () => void;
  onEditPicture: () => void;
  onOpenPicture: () => void;
  onMakeItem?: (line: CurrentLine) => void;
  /** The button at the end */
  children: ReactNode;
}) {
  const { editor, onMakeItem, linkedItems } = props;
  const at = useEditorState({
    editor,
    selector: ({ editor }) => lookAt(editor, linkedItems),
  });
  const run = () => editor.chain().focus();
  const isSpecial = at.isPlainText || at.isInTable;

  return (
    <ToolbarFrame>
      <Menu
        tool
        label="Text style"
        value={at.level ? `Heading ${at.level}` : "Text"}
        disabled={isSpecial}
        groups={[
          {
            entries: [
              {
                label: "Text",
                checked: !at.level,
                onSelect: () => run().setParagraph().run(),
              },
              // Small headings are rare, so they are only here for a page that has them
              ...HEADING_LEVELS.filter((level) => level <= Math.max(3, at.level ?? 0)).map(
                (level): MenuEntry => ({
                  label: `Heading ${level}`,
                  checked: at.level === level,
                  onSelect: () => run().setHeading({ level }).run(),
                }),
              ),
            ],
          },
        ]}
      />
      <Line />
      <Tool
        label={`Bold (${shortcutLabel("B")})`}
        icon={Bold}
        pressed={at.isBold}
        disabled={at.isPlainText}
        onClick={() => run().toggleBold().run()}
      />
      <Tool
        label={`Italic (${shortcutLabel("I")})`}
        icon={Italic}
        pressed={at.isItalic}
        disabled={at.isPlainText}
        onClick={() => run().toggleItalic().run()}
      />
      <Tool
        label="Strikethrough"
        icon={Strikethrough}
        isRare
        pressed={at.isStruck}
        disabled={at.isPlainText}
        onClick={() => run().toggleStrike().run()}
      />
      <Tool
        label={`Code (${shortcutLabel("E")})`}
        icon={Code}
        isRare
        pressed={at.isCode}
        disabled={at.isPlainText}
        onClick={() => run().toggleCode().run()}
      />
      <Tool
        label="Link"
        icon={Link}
        pressed={at.isLink}
        disabled={at.isPlainText}
        onClick={props.onEditLink}
      />
      <Line />
      <Tool
        label="Bullets"
        icon={List}
        pressed={at.isBullets}
        disabled={isSpecial}
        onClick={() => run().toggleBulletList().run()}
      />
      <Tool
        label="Numbers"
        icon={ListOrdered}
        pressed={at.isNumbers}
        disabled={isSpecial}
        onClick={() => run().toggleOrderedList().run()}
      />
      <Tool
        label="Checklist"
        icon={ListTodo}
        pressed={at.isChecklist}
        disabled={isSpecial}
        onClick={() => run().toggleTaskList().run()}
      />
      <Line isRare />
      <Menu
        tool
        label="Insert"
        icon={Plus}
        disabled={at.isPlainText}
        groups={[
          { entries: entriesFor(editor, props.blocks, at.isInTable) },
          { heading: "Templates", entries: entriesFor(editor, props.templates, at.isInTable) },
        ]}
      />
      {at.isInTable && (
        <Menu tool label="Table" icon={Table} groups={tableGroups(editor, at.align)} />
      )}
      {at.callout && (
        <Menu
          tool
          label="Callout"
          icon={MessageSquareQuote}
          groups={[
            {
              entries: CALLOUT_KINDS.map((kind) => ({
                label: CALLOUT_NAMES[kind],
                checked: at.callout === kind,
                onSelect: () => setCallout(editor, kind),
              })),
            },
            { entries: [{ label: "Remove the box", onSelect: () => removeCallout(editor) }] },
          ]}
        />
      )}
      {at.hasPicture && (
        <>
          {at.canOpenPicture && (
            <Tool label="Open picture" icon={Maximize2} showLabel onClick={props.onOpenPicture} />
          )}
          <Tool label="Edit picture..." icon={Image} showLabel onClick={props.onEditPicture} />
        </>
      )}
      {onMakeItem && at.canMakeItem && (
        <Tool
          label="Make an item"
          icon={SquareArrowOutUpRight}
          showLabel
          onClick={() => {
            const line = currentChecklistLine(editor.state);
            if (line) onMakeItem(line);
          }}
        />
      )}
      <span className="ml-auto flex items-center gap-2 text-xs text-ink-muted">
        {at.total > 0 && !at.hasPicture && (
          // Another row of tools would move the text while someone clicks into it
          <span className="tabular-nums @max-2xl:hidden">
            {at.ticked} of {at.total} done
          </span>
        )}
        {props.children}
      </span>
    </ToolbarFrame>
  );
}

function entriesFor(editor: Editor, blocks: readonly Block[], isInTable: boolean): MenuEntry[] {
  return blocks.map((block) => ({
    label: block.label,
    icon: block.icon,
    disabled: isInTable && !block.isInline,
    onSelect: () => block.insert(editor),
  }));
}

function tableGroups(editor: Editor, align: ColumnAlign): MenuGroup[] {
  const run = () => editor.chain().focus();
  const alignment = (label: string, value: ColumnAlign): MenuEntry => ({
    label,
    checked: (align ?? "left") === value,
    onSelect: () => alignColumns(editor, value === "left" ? null : value),
  });
  return [
    {
      entries: [
        { label: "Add row above", onSelect: () => run().addRowBefore().run() },
        { label: "Add row below", onSelect: () => run().addRowAfter().run() },
        { label: "Add column to the left", onSelect: () => run().addColumnBefore().run() },
        { label: "Add column to the right", onSelect: () => run().addColumnAfter().run() },
      ],
    },
    {
      heading: "Column",
      entries: [
        alignment("Align left", "left"),
        alignment("Center", "center"),
        alignment("Align right", "right"),
      ],
    },
    {
      entries: [
        { label: "Delete row", onSelect: () => deleteFromTable(editor, "row") },
        { label: "Delete column", onSelect: () => deleteFromTable(editor, "column") },
        { label: "Delete table", danger: true, onSelect: () => run().deleteTable().run() },
      ],
    },
  ];
}

function Tool(props: {
  label: string;
  icon: LucideIcon;
  /** Next to the icon, for what people cannot guess from it */
  showLabel?: boolean;
  /** Gives its room to others on a phone */
  isRare?: boolean;
  pressed?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={props.showLabel ? undefined : props.label}
      title={props.showLabel ? undefined : props.label}
      aria-pressed={props.pressed}
      disabled={props.disabled}
      onClick={props.onClick}
      className={`${TOOL_BUTTON} ${props.isRare ? "@max-md:hidden" : ""}`}
    >
      <props.icon className="h-3.5 w-3.5" />
      {props.showLabel && props.label}
    </button>
  );
}

function Line({ isRare }: { isRare?: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={`mx-0.5 h-4 w-px bg-border-subtle ${isRare ? "@max-md:hidden" : ""}`}
    />
  );
}

function isVisibleToolbarButton(button: HTMLButtonElement, container: HTMLElement | null): boolean {
  if (button.disabled || button.hidden || button.closest("[hidden]")) return false;
  if (button.getClientRects().length === 0) return false;
  if (typeof button.checkVisibility === "function" && !button.checkVisibility()) return false;
  for (let el: HTMLElement | null = button; el && el !== container; el = el.parentElement) {
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") return false;
  }
  return true;
}

/** One stop for the Tab key. The arrow keys move from button to button. */
export function ToolbarFrame({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const currentRef = useRef<HTMLButtonElement | null>(null);

  const allButtons = () =>
    [...(ref.current?.querySelectorAll("button") ?? [])].filter(
      (button) => !button.closest('[role="menu"]'),
    );
  const buttons = () =>
    allButtons().filter((button) => isVisibleToolbarButton(button, ref.current));
  const makeCurrent = (button: HTMLButtonElement | undefined) => {
    for (const each of allButtons()) each.tabIndex = each === button ? 0 : -1;
    currentRef.current = button ?? null;
  };
  const syncTabStops = () => {
    const visible = buttons();
    makeCurrent(visible.find((button) => button === currentRef.current) ?? visible[0]);
  };

  // After every change, because the buttons depend on the text at the cursor
  useLayoutEffect(() => {
    syncTabStops();
  });

  // Also keep roving tabindex off responsive @max-md:hidden buttons if the container resizes
  useEffect(() => {
    const container = ref.current;
    if (!container || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      const all = [...container.querySelectorAll("button")].filter(
        (button) => !button.closest('[role="menu"]'),
      );
      const visible = all.filter((button) => isVisibleToolbarButton(button, container));
      const active = visible.find((button) => button === currentRef.current) ?? visible[0];
      for (const each of all) each.tabIndex = each === active ? 0 : -1;
      currentRef.current = active ?? null;
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, []);

  function onKeyDown(event: KeyboardEvent) {
    const all = buttons();
    const index = all.indexOf(document.activeElement as HTMLButtonElement);
    if (all.length === 0 || index < 0) return;
    const next = {
      ArrowRight: all[(index + 1) % all.length],
      ArrowLeft: all[(index - 1 + all.length) % all.length],
      Home: all[0],
      End: all.at(-1),
    }[event.key];
    if (!next) return;
    event.preventDefault();
    next.focus();
  }

  return (
    <div
      ref={ref}
      role="toolbar"
      aria-label="Formatting"
      onKeyDown={onKeyDown}
      onFocus={({ target }) => makeCurrent(buttons().find((button) => button.contains(target)))}
      // A click on a button must not take the cursor out of the text
      onMouseDown={(event) => event.preventDefault()}
      className="flex flex-wrap items-center gap-0.5"
    >
      {children}
    </div>
  );
}

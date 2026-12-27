import { formatHumanDateKey } from "@b4work/contracts/date";
import { PAGE_TEMPLATES } from "@b4work/contracts/pageTemplates";
import type { Editor } from "@tiptap/core";
import { Fragment } from "@tiptap/pm/model";
import {
  CalendarDays,
  CheckCircle2,
  Code,
  FileText,
  Heading1,
  Heading2,
  Heading3,
  Image,
  LayoutTemplate,
  List,
  ListOrdered,
  ListTodo,
  type LucideIcon,
  MessageSquareQuote,
  Minus,
  Paperclip,
  Quote,
  Table,
} from "lucide-react";
import { chooseFiles } from "../lib/files.ts";
import { CALLOUT_NAMES, setCallout } from "./callouts.ts";
import { EditedPage } from "./convert.ts";
import { insertFiles } from "./files.ts";
import { CALLOUT_KINDS } from "./markdown/document.ts";

/** Something that can go into a page: from the "Insert" menu, or by typing "/" and its name. */
export interface Block {
  label: string;
  icon: LucideIcon;
  /** Other words that someone may look for */
  words?: string;
  /** Goes into a line of text, so it is also possible in a table */
  isInline?: boolean;
  insert: (editor: Editor) => void;
}

const heading = (level: 1 | 2 | 3, icon: LucideIcon): Block => ({
  label: `Heading ${level}`,
  icon,
  words: `h${level} title`,
  insert: (editor) => editor.chain().focus().toggleHeading({ level }).run(),
});

/** What the toolbar has buttons for, so that "/" finds it too. */
export const STYLES: readonly Block[] = [
  heading(1, Heading1),
  heading(2, Heading2),
  heading(3, Heading3),
  {
    label: "Bullets",
    icon: List,
    words: "list",
    insert: (editor) => editor.chain().focus().toggleBulletList().run(),
  },
  {
    label: "Numbers",
    icon: ListOrdered,
    words: "numbered ordered list",
    insert: (editor) => editor.chain().focus().toggleOrderedList().run(),
  },
  {
    label: "Checklist",
    icon: ListTodo,
    words: "todo to-do task checkbox list",
    insert: (editor) => editor.chain().focus().toggleTaskList().run(),
  },
];

/** The kinds of callouts, which "/" finds by their name. */
export const CALLOUTS: readonly Block[] = CALLOUT_KINDS.map((kind) => ({
  label: `Callout: ${CALLOUT_NAMES[kind]}`,
  icon: MessageSquareQuote,
  words: "box alert",
  insert: (editor) => setCallout(editor, kind),
}));

export function insertableBlocks(options: {
  todayKey: string;
  canLinkPages: boolean;
  onLinkItem?: () => void;
  onAddPicture: () => void;
}): Block[] {
  return [
    {
      label: "Table",
      icon: Table,
      words: "grid columns rows",
      insert: (editor) => editor.chain().focus().insertTable({ rows: 3, cols: 3 }).run(),
    },
    {
      label: "Picture...",
      icon: Image,
      words: "image photo",
      isInline: true,
      insert: options.onAddPicture,
    },
    {
      label: "File...",
      icon: Paperclip,
      words: "attachment upload document pdf",
      isInline: true,
      insert: (editor) => {
        editor.view.focus(); // Where the keyboard goes back to
        void chooseFiles().then((files) => insertFiles(editor, files));
      },
    },
    {
      label: "Callout",
      icon: MessageSquareQuote,
      words: "box alert",
      insert: (editor) => setCallout(editor, "note"),
    },
    {
      label: "Quote",
      icon: Quote,
      words: "blockquote",
      insert: (editor) => editor.chain().focus().toggleBlockquote().run(),
    },
    {
      label: "Code block",
      icon: Code,
      words: "snippet pre",
      insert: (editor) => editor.chain().focus().toggleCodeBlock().run(),
    },
    {
      label: "Divider",
      icon: Minus,
      words: "line ruler separator hr",
      insert: (editor) => editor.chain().focus().setHorizontalRule().run(),
    },
    ...(options.canLinkPages
      ? [
          {
            label: "Link to a page",
            icon: FileText,
            words: "wiki mention",
            isInline: true,
            // Opens the list of pages, like typing it does
            insert: (editor: Editor) => editor.chain().focus().insertContent("[[").run(),
          },
        ]
      : []),
    ...(options.onLinkItem
      ? [
          {
            label: "Link to an item",
            icon: CheckCircle2,
            words: "task mention item",
            isInline: true,
            insert: options.onLinkItem,
          },
        ]
      : []),
    {
      label: "Today's date",
      icon: CalendarDays,
      words: "day calendar now",
      isInline: true,
      insert: (editor) =>
        editor.chain().focus().insertContent(formatHumanDateKey(options.todayKey)).run(),
    },
  ];
}

export function templateBlocks(own: readonly { name: string; contentMd: string }[]): Block[] {
  const template = (name: string, markdown: string): Block => ({
    label: name,
    icon: LayoutTemplate,
    words: "template",
    insert: (editor) => insertMarkdown(editor, markdown),
  });
  return [...own, ...PAGE_TEMPLATES].map(({ name, contentMd }) => template(name, contentMd));
}

/** Puts the blocks of another page at the cursor, in place of an empty line. */
function insertMarkdown(editor: Editor, markdown: string): void {
  const { doc } = new EditedPage(editor.schema, markdown);
  const { to } = editor.state.selection;
  editor.chain().focus().insertContentAt(to, Fragment.from(doc.children)).run();
}

/** Blocks with every word of the query in their name, or in the other words for them. */
export function findBlocks(blocks: readonly Block[], query: string): Block[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const isStart = (block: Block) => block.label.toLowerCase().startsWith(words.join(" "));
  return blocks
    .filter((block) => {
      const all = `${block.label} ${block.words ?? ""}`.toLowerCase().split(/[^\p{L}\p{N}-]+/u);
      return words.every((word) => all.some((other) => other.startsWith(word)));
    })
    .sort((a, b) => Number(isStart(b)) - Number(isStart(a)));
}

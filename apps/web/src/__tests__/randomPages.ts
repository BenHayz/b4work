import type { DocMark, DocNode } from "../editor/markdown/document.ts";

/** Makes choices that look random, but are the same every time for the same number. */
export class Dice {
  private state: number;

  constructor(seed: number) {
    this.state = seed;
  }

  /** A whole number from 0 up to, but not including, `count` (mulberry32) */
  below(count: number): number {
    this.state = (this.state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32) * count);
  }

  pick<T>(options: readonly T[]): T {
    return options[this.below(options.length)] as T;
  }

  chance(percent: number): boolean {
    return this.below(100) < percent;
  }

  times<T>(least: number, most: number, make: (index: number) => T): T[] {
    return Array.from({ length: least + this.below(most - least + 1) }, (_, index) => make(index));
  }
}

/** Words, and signs that mean something in Markdown */
const WORDS = [
  ...["plan", "a", "Zoë", "2026", "日本", "👍", "é", "…", "\u00a0", '"quoted"', "(see)", "note:"],
  ...[
    "*",
    "**",
    "a*b",
    "*b*",
    "_",
    "__",
    "_it_",
    "x_y_z",
    "~",
    "~~",
    "`",
    "```",
    "x`y",
    "\\",
    "\\*",
  ],
  ...["#", "##", ">", "-", "+", "---", "===", "1.", "10.", "3.", "1)", ":", "::", "|", "||"],
  ...["[", "]", "[x]", "[ ]", "foo]", "![", "!", "(", ")", "[a](b)", "[[Page]]", "[[Page|other]]"],
  ...["<", "<b>", "</b>", "<div>", "&", "&amp;", "&copy;", "$5", "50%"],
  ...["https://example.com", "https://example.com/a_b_c?x=1&y=2", "www.example.com"],
  "alex@example.com",
];
const ADDRESSES = [
  ...["https://example.com", "https://example.com/a b", "https://example.com/?a=1&copy;=2"],
  ...[
    "mailto:alex@example.com",
    "tel:+1-555-0100",
    "#section(1)",
    "/files/0123456789abcdef0123456789abcdef/a(b).pdf",
    "https://example.com/a)b",
    "https://example.com/x_y*z",
  ],
];
const CODE = [
  ...["", "a", "a\n", "a\n\nb", "\n", "  indented\n\n", "```\nx\n```", "~~~", "<b>", "- a\n- b"],
];

function randomText(dice: Dice): string {
  const words = dice.times(1, 4, () => dice.pick(WORDS) + (dice.chance(70) ? " " : ""));
  return (dice.chance(20) ? " " : "") + words.join("");
}

function randomMarks(dice: Dice): DocMark[] {
  const marks: DocMark[] = [];
  if (dice.chance(25)) marks.push({ type: "bold" });
  if (dice.chance(25)) marks.push({ type: "italic" });
  if (dice.chance(10)) marks.push({ type: "strike" });
  if (dice.chance(12)) {
    const title = dice.pick([null, null, "Title", 'A "good" one']);
    marks.push({ type: "link", attrs: { href: dice.pick(ADDRESSES), title } });
  }
  return marks;
}

function randomInline(dice: Dice): DocNode[] {
  let isAfterWord = false;
  return dice.times(0, 5, () => {
    const node = randomPiece(dice, isAfterWord);
    isAfterWord = node.type === "text" && node.text?.trim() !== "";
    return node;
  });
}

function randomPiece(dice: Dice, isAfterWord: boolean): DocNode {
  if (dice.chance(8)) return { type: "hardBreak" };
  const marks = randomMarks(dice);
  if (dice.chance(4)) return { type: "itemMention", attrs: { id: "1234abcd" }, marks };
  const isInLink = marks.some((mark) => mark.type === "link");
  if (!isInLink && dice.chance(6)) {
    const target = dice.pick(["Page", "a*b* c", "x_y", "Page#Part", "[not a title]", "`x` & y"]);
    const label = dice.pick([null, null, "other", "*words*"]);
    return { type: "pageLink", attrs: { target, label }, marks };
  }
  if (dice.chance(4)) {
    const alt = dice.pick(["", "A cat", "a*b*c", "x]y"]);
    const attrs = { src: "https://example.com/a.png", alt, title: dice.pick([null, "Title"]) };
    return { type: "picture", attrs, marks };
  }
  // At the start of a line, a tag would start a block of HTML
  if (isAfterWord && dice.chance(6)) {
    const source = dice.pick(["<kbd>", "</kbd>", "<!-- a comment -->"]);
    return { type: "sourceInline", attrs: { source }, marks };
  }
  const text = randomText(dice);
  // Two kinds of code cannot be written: with backticks in a link, and with `\|` in a table
  const canBeCode = !(isInLink && text.includes("`")) && !/\\ *\|/.test(text);
  if (canBeCode && dice.chance(12)) marks.push({ type: "code" });
  return { type: "text", text, marks };
}

function randomParagraph(dice: Dice): DocNode {
  return { type: "paragraph", content: randomInline(dice) };
}

/** Any block, also one with others inside. `depth` says how many blocks it is in already. */
export function randomBlock(dice: Dice, depth = 0): DocNode {
  const inside = (most: number) => dice.times(1, most, () => randomBlock(dice, depth + 1));
  const type = dice.pick([
    ...["paragraph", "paragraph", "paragraph", "heading", "codeBlock", "horizontalRule"],
    ...(dice.chance(20) ? ["summaryMark"] : []),
    ...(depth < 3 ? ["bulletList", "bulletList", "orderedList", "orderedList", "taskList"] : []),
    ...(depth < 3 ? ["taskList", "table", "blockquote", "callout"] : []),
  ]);
  switch (type) {
    case "heading":
      return { type, attrs: { level: 1 + dice.below(6) }, content: randomInline(dice) };
    case "codeBlock": {
      const language = dice.pick([null, "js", "ts title=a", "c`d"]);
      return { type, attrs: { language }, content: [{ type: "text", text: dice.pick(CODE) }] };
    }
    case "horizontalRule":
      return { type };
    case "summaryMark":
      return { type, attrs: { source: `<!-- b4work:x:${dice.pick(["start 1", "end"])} -->` } };
    case "blockquote":
      return { type, content: inside(3) };
    case "callout": {
      const title = dice.pick(["", "Look here", "A **bold** title"]);
      const kind = dice.pick(["note", "tip", "warning"]);
      return { type, attrs: { kind, title }, content: inside(3) };
    }
    case "bulletList":
    case "taskList":
    case "orderedList": {
      const attrs = {
        tight: dice.chance(70),
        marker: dice.pick(["-", "*", "+"]),
        start: dice.pick([1, 1, 1, 3, 0, 9]),
        delimiter: dice.pick([".", ")"]),
      };
      const content = dice.times(1, 3, () => ({
        type: type === "taskList" ? "taskItem" : "listItem",
        attrs: { checked: dice.chance(50) },
        content: [randomParagraph(dice), ...(dice.chance(40) ? inside(2) : [])],
      }));
      return { type, attrs, content };
    }
    case "table": {
      const columns = 1 + dice.below(3);
      const content = dice.times(1, 3, (row) => ({
        type: "tableRow",
        content: Array.from({ length: columns }, () => ({
          type: row === 0 ? "tableHeader" : "tableCell",
          attrs: { align: dice.pick([null, "left", "center", "right"]) },
          content: [randomParagraph(dice)],
        })),
      }));
      return { type, content };
    }
    default:
      return randomParagraph(dice);
  }
}

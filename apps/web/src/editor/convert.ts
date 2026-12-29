import { Fragment, type Node, type Schema, Slice } from "@tiptap/pm/model";
import type { DocNode } from "./markdown/document.ts";
import { KeptMarkdown } from "./markdown/keep.ts";
import { readInline } from "./markdown/read.ts";

/** Marks that Markdown cannot represent on specific non-text inline atom nodes. */
export const DISALLOWED_ATOM_MARKS: Readonly<Record<string, readonly string[]>> = {
  pageLink: ["link", "code"],
  itemMention: ["link", "code"],
  picture: ["code"],
  sourceInline: ["code"],
};

/** A part of a page as a node of the editor. */
function editorNode(schema: Schema, part: DocNode): Node {
  const disallowed = DISALLOWED_ATOM_MARKS[part.type];
  const marks = part.marks
    ?.filter((mark) => !disallowed?.includes(mark.type))
    .map((mark) => schema.mark(mark.type, mark.attrs));
  if (part.type === "text") return schema.text(part.text ?? "", marks);
  const content = part.content?.map((child) => editorNode(schema, child)) ?? [];
  if (part.type === "callout") {
    const title = String(part.attrs?.title ?? "");
    content.unshift(schema.node("calloutTitle", null, title ? schema.text(title) : undefined));
  }
  return schema.node(part.type, part.attrs, content, marks);
}

/**
 * The editor turns an address into a link when someone types a space after it. At the end of a
 * text that has not happened yet, but the page is saved already.
 */
function withLastAddress(content: DocNode[]): DocNode[] {
  const last = content.at(-1);
  const word = last?.type === "text" ? /\S+$/.exec(last.text ?? "")?.[0] : undefined;
  const marks = last?.marks ?? [];
  if (!word || marks.some((mark) => mark.type === "link" || mark.type === "code")) return content;
  if (!/@|:\/\/|www\./i.test(word)) return content;

  const read = readInline(word);
  const isAddress = read.every(
    ({ type, marks = [] }) =>
      type === "text" && marks.length < 2 && (marks[0]?.type ?? "link") === "link",
  );
  if (!isAddress || read.map((part) => part.text).join("") !== word) return content;
  const before = last?.text?.slice(0, -word.length);
  return [
    ...content.slice(0, -1),
    ...(before ? [{ type: "text", text: before, marks }] : []),
    ...read.map((part) => ({ ...part, marks: [...marks, ...(part.marks ?? [])] })),
  ];
}

/** Pages say how they are written, and the editor has a document made of nodes. This has both. */
export class EditedPage {
  /** The page in the editor's terms */
  readonly doc: Node;

  private readonly kept: KeptMarkdown;
  /** Parts that stay the same are the same objects, so only what changes is written again */
  private readonly parts = new WeakMap<Node, DocNode>();

  constructor(schema: Schema, markdown: string) {
    this.kept = new KeptMarkdown(markdown);
    const blocks = this.kept.blocks.map((block) => editorNode(schema, block));
    // There is always a place to go on writing
    if (blocks.at(-1)?.type.name !== "paragraph") blocks.push(schema.node("paragraph"));
    this.doc = schema.node("doc", null, blocks);
    this.recognize(this.doc);
  }

  /** Finds the blocks of the page in a document that the editor put together from it. */
  recognize(doc: Node): void {
    this.kept.blocks.forEach((block, index) => {
      const node = doc.maybeChild(index);
      if (node?.eq(this.doc.child(index))) this.parts.set(node, block);
    });
  }

  /** The Markdown of the page as it is in the editor now. */
  write(doc: Node): string {
    return this.kept.write(doc.children.map((block) => this.partOf(block)));
  }

  private partOf(node: Node): DocNode {
    let part = this.parts.get(node);
    if (!part) {
      part = partOf(node, (child) => this.partOf(child));
      this.parts.set(node, part);
    }
    return part;
  }
}

function partOf(node: Node, childPart: (child: Node) => DocNode): DocNode {
  const marks = node.marks.map((mark) => ({ type: mark.type.name, attrs: mark.attrs }));
  if (node.isText) return { type: "text", text: node.text ?? "", marks };
  let children = node.children;
  let attrs = node.attrs;
  if (node.type.name === "callout" && children[0]?.type.name === "calloutTitle") {
    attrs = { ...attrs, title: children[0].textContent };
    children = children.slice(1);
  }
  const content = children.map(childPart);
  return {
    type: node.type.name,
    attrs,
    marks,
    content: node.inlineContent && !node.type.spec.code ? withLastAddress(content) : content,
  };
}

/** Text that someone copies out of the editor, as the parts of a page. */
export function partsOf(content: Fragment): DocNode[] {
  const part = (node: Node): DocNode => partOf(node, part);
  return content.content.map(part);
}

/** Parts of a page, ready to go into the middle of another one. */
export function sliceOf(schema: Schema, parts: readonly DocNode[]): Slice {
  return Slice.maxOpen(Fragment.from(parts.map((part) => editorNode(schema, part))));
}

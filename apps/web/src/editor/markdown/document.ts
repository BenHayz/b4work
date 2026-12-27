import { ITEM_MENTION_RE } from "@b4work/contracts/itemMentions";

/** Formatting of a piece of text, as the editor keeps it. */
export interface DocMark {
  type: string;
  attrs?: Record<string, unknown>;
}

/** A part of a page as the editor keeps it: the JSON form of its document. */
export interface DocNode {
  type: string;
  attrs?: Record<string, unknown>;
  content?: DocNode[];
  marks?: DocMark[];
  text?: string;
}

export const CALLOUT_KINDS = ["note", "tip", "important", "warning", "caution"] as const;
export type CalloutKind = (typeof CALLOUT_KINDS)[number];

export { ITEM_MENTION_RE };

/** All text inside a node, one line per line break. */
export function textOf(node: DocNode): string {
  if (node.type === "text") return node.text ?? "";
  if (node.type === "hardBreak") return "\n";
  if (node.type === "pageLink") return String(node.attrs?.label || node.attrs?.target || "");
  if (node.type === "itemMention") return String(node.attrs?.label || "");
  return (node.content ?? []).map(textOf).join("");
}

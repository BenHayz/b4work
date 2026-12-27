import { parseItemMentionHref } from "@b4work/contracts/itemMentions";
import { useQuery } from "@tanstack/react-query";
import { Node } from "@tiptap/core";
import {
  type NodeViewProps,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  useEditorState,
} from "@tiptap/react";
import { mentionLabel, mentionedItemQuery } from "../lib/mentions.ts";
import { wordsOf } from "./lists.ts";
import { ITEM_MENTION_RE } from "./markdown/document.ts";

/**
 * An item of this app: `[Title](b4work://item/<id>)` (or legacy `` `task:1234abcd` ``) in Markdown.
 */
export const ItemMention = Node.create({
  name: "itemMention",
  group: "inline",
  inline: true,
  atom: true,

  addAttributes() {
    return {
      id: { default: "", rendered: false },
      label: { default: null, rendered: false },
    };
  },

  parseHTML() {
    return [
      {
        tag: "a[href]",
        priority: 60,
        getAttrs: (link) => {
          const id = parseItemMentionHref(link.getAttribute("href") ?? "");
          if (!id) return false;
          const label = link.textContent?.replace(/\s+/g, " ").trim() || null;
          return { id, label };
        },
      },
      {
        tag: "code",
        priority: 60,
        getAttrs: (code) => {
          const id = ITEM_MENTION_RE.exec(code.textContent ?? "")?.[1];
          return id ? { id, label: null } : false;
        },
      },
    ];
  },

  renderHTML({ node }) {
    const label = node.attrs.label ? String(node.attrs.label).trim() : "";
    if (label) {
      return ["a", { href: `b4work://item/${node.attrs.id}` }, label];
    }
    return ["code", `task:${node.attrs.id}`];
  },

  renderText({ node }) {
    const label = node.attrs.label ? String(node.attrs.label).trim() : "";
    return label || `\`task:${node.attrs.id}\``;
  },

  addNodeView() {
    return ReactNodeViewRenderer(MentionedItem, { as: "span" });
  },
});

function MentionedItem({ node, editor, getPos }: NodeViewProps) {
  const id = String(node.attrs.id);
  const embeddedLabel = node.attrs.label ? String(node.attrs.label) : null;
  const { data: item } = useQuery(mentionedItemQuery(id));
  const line = useEditorState({
    editor,
    selector: ({ editor }) => {
      const place = getPos();
      return place === undefined ? "" : wordsOf(editor.state.doc.resolve(place).parent);
    },
  });

  const label = mentionLabel(item, line, embeddedLabel);

  return (
    <NodeViewWrapper as="span">
      <button
        type="button"
        data-item={item?.id ?? id}
        data-done={item?.completedAt ? "" : undefined}
        title={item ? `Open “${item.title}”` : item === null ? label : undefined}
        disabled={!item}
        onClick={() => item && editor.storage.host.current.onOpenItem?.(item.id)}
      >
        {label}
      </button>
    </NodeViewWrapper>
  );
}

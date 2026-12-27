import { Node } from "@tiptap/core";
import { CodeBlock } from "@tiptap/extension-code-block";

/** HTML, or lines like "[label]: address". The editor shows them the way they are written. */
export const SourceBlock = CodeBlock.extend({
  name: "sourceBlock",
  addAttributes: () => ({}),
  addCommands: () => ({}),
  addInputRules: () => [],
  addProseMirrorPlugins: () => [],

  parseHTML() {
    return [{ tag: "pre[data-source]", priority: 60, preserveWhitespace: "full" }];
  },

  renderHTML({ node }) {
    const kind = /^\s*\[/.test(node.textContent) ? "links" : "html";
    return ["pre", { "data-source": kind, spellcheck: "false" }, 0];
  },
});

/** Where the part of a page begins and ends that B4Work writes itself. */
export const SummaryMark = Node.create({
  name: "summaryMark",
  group: "block",
  atom: true,
  // Otherwise the keyboard starts on it, and the first letter that someone types replaces it
  selectable: false,

  addAttributes() {
    return { source: { default: "", rendered: false } };
  },

  parseHTML() {
    return [
      {
        tag: "div[data-summary-mark]",
        getAttrs: (mark) => ({ source: mark.getAttribute("data-summary-mark") ?? "" }),
      },
    ];
  },

  // Its words come from the style sheet, so that nobody finds them in what they copied
  renderHTML({ node }) {
    return ["div", { "data-summary-mark": node.attrs.source }];
  },

  renderText({ node }) {
    return node.attrs.source;
  },
});

/** An HTML tag within a line of text. */
export const SourceInline = Node.create({
  name: "sourceInline",
  group: "inline",
  inline: true,
  atom: true,

  addAttributes() {
    return { source: { default: "", rendered: false } };
  },

  parseHTML() {
    return [
      {
        tag: "code[data-source]",
        priority: 60,
        getAttrs: (code) => ({ source: code.textContent ?? "" }),
      },
    ];
  },

  renderHTML({ node }) {
    return ["code", { "data-source": "html" }, node.attrs.source];
  },

  renderText({ node }) {
    return node.attrs.source;
  },
});

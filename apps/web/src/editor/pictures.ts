import { readFileAddress } from "@b4work/contracts/files";
import { type Editor, Node, mergeAttributes } from "@tiptap/core";
import type { Node as PageNode } from "@tiptap/pm/model";
import { type EditorState, NodeSelection, Plugin } from "@tiptap/pm/state";
import { missingPicture } from "../lib/files.ts";
import { readStored, writeStored } from "../lib/useStoredState.ts";

const SHOWN_SITES_KEY = "b4-picture-sites";
const MOST_SITES = 200;

/** Sites whose pictures this browser loads, because someone asked for them. */
function shownSites(): string[] {
  const stored = readStored(SHOWN_SITES_KEY);
  return Array.isArray(stored) ? stored.filter((site) => typeof site === "string") : [];
}

/** The site that a picture comes from, or nothing when it is on this computer. */
export function siteOf(address: string): string | null {
  try {
    const url = new URL(address, window.location.href);
    if (!/^https?:$/.test(url.protocol)) return null;
    return url.origin === window.location.origin ? null : url.host;
  } catch {
    return null;
  }
}

/** Loads pictures from this site from now on. */
function showPicturesFrom(site: string): void {
  const others = shownSites().filter((shown) => shown !== site);
  writeStored(SHOWN_SITES_KEY, [site, ...others].slice(0, MOST_SITES));
  window.dispatchEvent(new CustomEvent(SHOWN_SITES_KEY));
}

/**
 * A picture. Loading one from another site tells that site that someone looks at the page, and an
 * agent could put anything into its address. So those wait until someone wants to see them.
 */
export const Picture = Node.create({
  name: "picture",
  group: "inline",
  inline: true,
  draggable: true,

  addAttributes() {
    return {
      src: { default: "" },
      alt: { default: "" },
      title: { default: null },
    };
  },

  parseHTML() {
    // The data of a whole picture is too long for a page, and other addresses only work elsewhere
    const isKept = (address: string) =>
      /^https?:/i.test(address) || readFileAddress(address) !== null;
    return [{ tag: "img[src]", getAttrs: (img) => isKept(img.getAttribute("src") ?? "") && null }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["img", mergeAttributes(HTMLAttributes, { referrerpolicy: "no-referrer" })];
  },

  renderText({ node }) {
    return node.attrs.alt;
  },

  addNodeView() {
    return ({ node }) => {
      let current = node;
      const dom = document.createElement("span");
      dom.className = "picture";
      const draw = () => drawPicture(dom, current);
      window.addEventListener(SHOWN_SITES_KEY, draw);
      draw();
      return {
        dom,
        update(next) {
          if (next.type !== current.type) return false;
          const isSame = next.hasMarkup(current.type, current.attrs);
          current = next;
          if (!isSame) draw();
          return true;
        },
        stopEvent: (event) => event.target instanceof HTMLButtonElement,
        ignoreMutation: () => true,
        destroy: () => window.removeEventListener(SHOWN_SITES_KEY, draw),
      };
    };
  },

  addProseMirrorPlugins() {
    const { editor, type } = this;
    return [
      new Plugin({
        props: {
          handleDoubleClickOn(view, _place, node, nodePlace, _event, isDirect) {
            if (!isDirect || node.type !== type) return false;
            // The first click selected it, and the second one took that away
            const selection = NodeSelection.create(view.state.doc, nodePlace);
            view.dispatch(view.state.tr.setSelection(selection));
            editor.storage.host.current.onOpenPicture?.();
            return true;
          },
        },
      }),
    ];
  },
});

function drawPicture(dom: HTMLElement, node: PageNode): void {
  const { src, alt, title } = node.attrs;
  const site = siteOf(src);
  if (site === null || shownSites().includes(site)) {
    const picture = document.createElement("img");
    picture.referrerPolicy = "no-referrer";
    picture.alt = alt;
    if (title) picture.title = title;
    picture.addEventListener("error", () => dom.replaceChildren(note(missingPicture(src, alt))));
    picture.src = src;
    dom.replaceChildren(picture);
    return;
  }
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = `Show pictures from ${site}`;
  button.addEventListener("click", () => showPicturesFrom(site));
  dom.replaceChildren(note(alt || "Picture"), button);
}

export function selectedPicture(
  state: EditorState,
): { address: string; description: string } | null {
  const { selection } = state;
  if (!(selection instanceof NodeSelection) || selection.node.type.name !== Picture.name)
    return null;
  const { src, alt } = selection.node.attrs;
  return { address: src, description: alt };
}

/**
 * Changes the selected picture or adds a new one. Pages from elsewhere can have pictures with other
 * addresses, but a new address has to be one on the web.
 */
export function savePicture(editor: Editor, address: string, description: string): boolean {
  const isNew = selectedPicture(editor.state)?.address !== address;
  if (isNew && !/^https?:\/\/[^/]/i.test(address)) return false;
  const site = siteOf(address);
  // Whoever adds a picture wants to see it
  if (site) showPicturesFrom(site);
  const attrs = { src: address, alt: description };
  const chain = editor.chain().focus();
  return selectedPicture(editor.state)
    ? chain.updateAttributes(Picture.name, attrs).run()
    : chain.insertContent({ type: Picture.name, attrs }).run();
}

function note(text: string): HTMLElement {
  const element = document.createElement("span");
  element.textContent = text;
  return element;
}

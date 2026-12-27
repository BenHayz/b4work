import { readFileAddress } from "@b4work/contracts/files";
import { type Editor, mergeAttributes, Node } from "@tiptap/core";
import type { Node as PageNode } from "@tiptap/pm/model";
import { type EditorState, NodeSelection, Plugin } from "@tiptap/pm/state";
import {
  externalPictureSite,
  isAllowedPictureAddress,
  missingPicture,
  scrubUrlControlChars,
} from "../lib/files.ts";
import { readStored, writeStored } from "../lib/useStoredState.ts";

const SHOWN_SITES_KEY = "b4-picture-sites";
const MOST_SITES = 200;

/** Sites whose pictures this browser loads, because someone asked for them. */
function shownSites(): string[] {
  const stored = readStored(SHOWN_SITES_KEY);
  return Array.isArray(stored) ? stored.filter((site) => typeof site === "string") : [];
}

/** The site that a picture comes from, or nothing when it is not an external web picture. */
export function siteOf(address: string): string | null {
  return externalPictureSite(address);
}

/** Whether a picture can currently be opened in the large viewer without bypassing site consent. */
export function canOpenPicture(address: string): boolean {
  const normalized = scrubUrlControlChars(address);
  if (readFileAddress(normalized) !== null) return true;
  const site = siteOf(normalized);
  return site !== null && shownSites().includes(site);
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
    const isKept = (address: string) => isAllowedPictureAddress(address);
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
            if (canOpenPicture(node.attrs.src)) editor.storage.host.current.onOpenPicture?.();
            return true;
          },
        },
      }),
    ];
  },
});

function drawPicture(dom: HTMLElement, node: PageNode): void {
  const { src, alt, title } = node.attrs;
  const normalized = scrubUrlControlChars(src);
  const isOwnFile = readFileAddress(normalized) !== null;
  const site = isOwnFile ? null : siteOf(normalized);
  if (isOwnFile || (site !== null && shownSites().includes(site))) {
    const picture = document.createElement("img");
    picture.referrerPolicy = "no-referrer";
    picture.alt = alt;
    if (title) picture.title = title;
    picture.addEventListener("error", () =>
      dom.replaceChildren(note(missingPicture(normalized, alt))),
    );
    picture.src = normalized;
    dom.replaceChildren(picture);
    return;
  }
  if (site !== null) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = `Show pictures from ${site}`;
    button.addEventListener("click", () => showPicturesFrom(site));
    dom.replaceChildren(note(alt || "Picture"), button);
    return;
  }
  // Never fetch disallowed internal addresses (such as `/api/...`) or unsafe schemes
  dom.replaceChildren(note(missingPicture("", alt)));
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
  const normalized = scrubUrlControlChars(address);
  const isNew = selectedPicture(editor.state)?.address !== normalized;
  const site = siteOf(normalized);
  if (isNew && site === null) return false;
  // Whoever adds a picture wants to see it
  if (site) showPicturesFrom(site);
  const attrs = { src: normalized, alt: description };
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

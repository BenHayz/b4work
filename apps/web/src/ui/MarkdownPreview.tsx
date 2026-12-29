import type { Item } from "@b4work/contracts";
import { extractItemMentions } from "@b4work/contracts/itemMentions";
import {
  extractMarkdownHeadings,
  findMarkdownHeading,
  githubHeadingSlug,
  toggleMarkdownChecklistLine,
} from "@b4work/contracts/wikiLinks";
import { useQueries } from "@tanstack/react-query";
import {
  type MouseEvent,
  type SyntheticEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { missingPicture } from "../lib/files.ts";
import {
  MARKDOWN_PREVIEW_INITIAL_CHARS,
  MARKDOWN_PREVIEW_LONG_THRESHOLD,
  renderSafePreviewHtml,
  sliceMarkdownPreview,
} from "../lib/markdown.ts";
import { mentionedItemQuery } from "../lib/mentions.ts";
import { pushToast } from "../lib/toast.tsx";
import { useUpdateItem } from "../lib/useItemMutations.ts";
import { QUIET_BUTTON } from "./buttonStyles.ts";
import { PictureViewer, type ShownPicture } from "./PictureViewer.tsx";

function decodeHeadingLabel(raw: string): string {
  const stripped = raw.replace(/^#/, "").trim();
  try {
    return decodeURIComponent(stripped);
  } catch {
    return stripped;
  }
}

function scrollHeadingIntoView(
  container: HTMLElement | null,
  markdown: string,
  rawHeading: string,
): boolean {
  const matched = findMarkdownHeading(markdown, rawHeading);
  if (!matched || !container) return false;
  const headings = extractMarkdownHeadings(markdown);
  const matchedIndex = headings.findIndex((h) => h.line === matched.line);
  const elements = Array.from(container.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6"));
  const targetEl =
    (matchedIndex >= 0 ? elements[matchedIndex] : undefined) ??
    elements.find(
      (el) => githubHeadingSlug(el.textContent ?? "") === githubHeadingSlug(matched.text),
    );
  if (!targetEl) return false;
  if (typeof targetEl.scrollIntoView === "function") {
    targetEl.scrollIntoView({ block: "start" });
  }
  return true;
}

/** The items that a text mentions, by what it calls them. */
function useMentionedItems(markdown: string): ReadonlyMap<string, Item | null | undefined> {
  const ids = useMemo(() => {
    const found = extractItemMentions(markdown);
    return [...new Set(found.map(({ normalizedId }) => normalizedId))];
  }, [markdown]);
  // Another function each time would make a new map each time
  const combine = useCallback(
    (results: { data?: Item | null }[]) =>
      new Map(results.map(({ data }, index) => [ids[index] ?? "", data])),
    [ids],
  );
  return useQueries({ queries: ids.map((id) => mentionedItemQuery(id)), combine });
}

/** Formatted Markdown, with checkboxes that tick and links to pages and items that open. */
export function MarkdownPreview(props: {
  markdown: string;
  className?: string;
  /** Gets the whole text after a checkbox in it was ticked. Without it, checkboxes are fixed. */
  onChange?: (markdown: string) => void;
  /** Without it, [[Page]] is plain text. */
  onOpenPage?: (title: string) => void;
  onOpenItem?: (id: string) => void;
  /** Toggles a linked item when its checklist checkbox is ticked. Defaults to updating the item. */
  onToggleItem?: (item: Item) => void;
  /** Links to pictures on other sites instead of loading them, which tells that site you looked. */
  linkRemoteImages?: boolean;
  /** Allow relative `*.md` cross-links for bundled offline Help guide docs only. */
  allowGuideLinks?: boolean;
  /** A click on the text, rather than on a link or a checkbox in it. */
  onClickText?: (e: MouseEvent<HTMLElement>) => void;
}) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const pendingHeadingRef = useRef<string | null>(null);
  const [openPicture, setOpenPicture] = useState<ShownPicture | null>(null);
  const [showAll, setShowAll] = useState(false);
  const updateItem = useUpdateItem();
  const { markdown, linkRemoteImages, allowGuideLinks } = props;
  const isLong = markdown.length > MARKDOWN_PREVIEW_LONG_THRESHOLD;
  const isTruncated = isLong && !showAll;
  const displayedMarkdown = useMemo(
    () => (isTruncated ? sliceMarkdownPreview(markdown, MARKDOWN_PREVIEW_INITIAL_CHARS) : markdown),
    [isTruncated, markdown],
  );
  const interactiveChecklists = Boolean(props.onChange);
  const wikiLinks = Boolean(props.onOpenPage);
  const mentionedItems = useMentionedItems(displayedMarkdown);
  const { html } = useMemo(
    () =>
      renderSafePreviewHtml(displayedMarkdown, {
        interactiveChecklists,
        wikiLinks,
        linkRemoteImages,
        allowGuideLinks,
        mentionedItem: (id) => mentionedItems.get(id.toLowerCase()),
      }),
    [
      displayedMarkdown,
      interactiveChecklists,
      wikiLinks,
      linkRemoteImages,
      allowGuideLinks,
      mentionedItems,
    ],
  );

  useEffect(() => {
    if (isTruncated || !pendingHeadingRef.current) return;
    const rawHeading = pendingHeadingRef.current;
    pendingHeadingRef.current = null;
    if (!scrollHeadingIntoView(boxRef.current, markdown, rawHeading)) {
      pushToast({
        tone: "info",
        message: `No heading “${decodeHeadingLabel(rawHeading)}” here.`,
      });
    }
  }, [isTruncated, markdown]);

  function tick(line: number, linkedMentionId?: string) {
    const linked = linkedMentionId ? mentionedItems.get(linkedMentionId) : undefined;
    if (linked) {
      const nextChecked = !linked.completedAt;
      if (props.onToggleItem) {
        props.onToggleItem(linked);
      } else {
        updateItem.mutate({
          id: linked.id,
          patch: { completedAt: nextChecked ? new Date().toISOString() : null },
        });
      }
      const next = toggleMarkdownChecklistLine(markdown, line, nextChecked);
      if (next !== markdown) props.onChange?.(next);
    } else {
      const next = toggleMarkdownChecklistLine(markdown, line);
      if (next === markdown) return;
      props.onChange?.(next);
    }
    // The change draws everything again, which takes the keyboard off the checkbox
    requestAnimationFrame(() => {
      boxRef.current?.querySelector<HTMLElement>(`input[data-check-line="${line}"]`)?.focus();
    });
  }

  function handleClick(e: MouseEvent<HTMLElement>) {
    const target = e.target as HTMLElement;
    const { checkLine, linkedMentionId } = target.dataset;
    if (checkLine) {
      // The box shows what the text says
      e.preventDefault();
      tick(Number(checkLine), linkedMentionId);
      return;
    }
    const page = target.closest<HTMLElement>("button[data-page]")?.dataset.page;
    if (page) {
      props.onOpenPage?.(page);
      return;
    }
    const item = target.closest<HTMLElement>("button[data-item]")?.dataset.item;
    if (item) {
      props.onOpenItem?.(item);
      return;
    }
    const picture = target.closest("button[data-picture]")?.querySelector("img");
    if (picture) {
      setOpenPicture({ address: addressOf(picture), description: picture.alt });
      return;
    }
    const anchor = target.closest<HTMLAnchorElement>("a[href^='#']");
    if (anchor) {
      const rawHref = anchor.getAttribute("href") ?? "";
      if (rawHref.length > 1) {
        e.preventDefault();
        if (scrollHeadingIntoView(boxRef.current, displayedMarkdown, rawHref)) return;
        if (isTruncated && findMarkdownHeading(markdown, rawHref)) {
          pendingHeadingRef.current = rawHref;
          setShowAll(true);
          return;
        }
        pushToast({
          tone: "info",
          message: `No heading “${decodeHeadingLabel(rawHref)}” here.`,
        });
        return;
      }
    }
    // Selecting text to copy it ends in a click too
    if (target.closest("a, summary, button") || window.getSelection()?.isCollapsed === false) {
      return;
    }
    props.onClickText?.(e);
  }

  return (
    <>
      {isTruncated ? (
        // biome-ignore lint/a11y/useKeyWithClickEvents: the buttons and links inside work with the keyboard, and callers of onClickText add a button of their own
        // biome-ignore lint/a11y/noStaticElementInteractions: delegates clicks inside rendered markdown; interactive elements inside are keyboard-accessible
        <div
          ref={boxRef}
          onClick={handleClick}
          onErrorCapture={showMissingPicture}
          className={props.className}
        >
          <div
            className="b4-document"
            // biome-ignore lint/security/noDangerouslySetInnerHtml: renderSafePreviewHtml only lets known-safe HTML through
            dangerouslySetInnerHTML={{ __html: html }}
          />
          <div className="mt-3 flex items-center gap-2 border-t border-border-subtle pt-2">
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                setShowAll(true);
              }}
              className={QUIET_BUTTON}
            >
              Show all ({markdown.length.toLocaleString("en-US")} characters)
            </button>
          </div>
        </div>
      ) : (
        // biome-ignore lint/a11y/useKeyWithClickEvents: the buttons and links inside work with the keyboard, and callers of onClickText add a button of their own
        // biome-ignore lint/a11y/noStaticElementInteractions: delegates clicks inside rendered markdown; interactive elements inside are keyboard-accessible
        <div
          ref={boxRef}
          onClick={handleClick}
          onErrorCapture={showMissingPicture}
          className={`b4-document ${props.className ?? ""}`}
          // biome-ignore lint/security/noDangerouslySetInnerHtml: renderSafePreviewHtml only lets known-safe HTML through
          dangerouslySetInnerHTML={{ __html: html }}
        />
      )}
      {openPicture && <PictureViewer picture={openPicture} onClose={() => setOpenPicture(null)} />}
    </>
  );
}

/** As it is in the text, without the address of this app in front. */
const addressOf = (picture: HTMLImageElement) => picture.getAttribute("src") ?? "";

/** Says that a picture is not there, which looks like in the editor. */
function showMissingPicture({ target }: SyntheticEvent): void {
  if (!(target instanceof HTMLImageElement)) return;
  const note = document.createElement("span");
  note.textContent = missingPicture(addressOf(target), target.alt);
  const frame = document.createElement("span");
  frame.className = "picture";
  frame.append(note);
  (target.closest("button[data-picture]") ?? target).replaceWith(frame);
}

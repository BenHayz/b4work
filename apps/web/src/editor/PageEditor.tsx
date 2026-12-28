import type { BootstrapPayload, Item, SpaceWithMeta } from "@b4work/contracts";
import { findWords, searchWords } from "@b4work/contracts/searchWords";
import { findMarkdownHeading } from "@b4work/contracts/wikiLinks";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { EditorContent, useEditorState } from "@tiptap/react";
import {
  type ReactNode,
  type Ref,
  type RefObject,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { continueListOnEnter } from "../lib/markdownEditing.ts";
import { mentionedItemQuery } from "../lib/mentions.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { consumeBufferedInput } from "../lib/shortcutState.ts";
import { resolveShortcutKey } from "../lib/shortcuts.ts";
import { pushToast } from "../lib/toast.tsx";
import { useAddFiles } from "../lib/useAddFiles.ts";
import { useUpdateItem } from "../lib/useItemMutations.ts";
import { useStoredState } from "../lib/useStoredState.ts";
import { AddFilesButton } from "../ui/AddFilesButton.tsx";
import { AutoGrowTextarea } from "../ui/AutoGrowTextarea.tsx";
import { TOOL_BUTTON } from "../ui/buttonStyles.ts";
import { PickItemDialog } from "../ui/PickItemDialog.tsx";
import { PictureViewer } from "../ui/PictureViewer.tsx";
import { useTextareaLinkSuggestions } from "../ui/TextareaLinkSuggestions.tsx";
import { CALLOUTS, insertableBlocks, STYLES, templateBlocks } from "./blocks.ts";
import { LinkDialog } from "./LinkDialog.tsx";
import { type CurrentLine, linkedChecklistItemIds, linkedItemIdOfChecklistNode } from "./lists.ts";
import { LivePage } from "./livePage.ts";
import { markMissingPages } from "./missingPages.ts";
import { PictureDialog } from "./PictureDialog.tsx";
import { selectedPicture } from "./pictures.ts";
import { Suggestions } from "./Suggestions.tsx";
import { Toolbar, ToolbarFrame } from "./Toolbar.tsx";

export interface PageEditorHandle {
  /** Puts the cursor at the start */
  focus: () => void;
  /** Shows a line of the Markdown, such as a heading */
  goToLine: (line: number) => void;
  /** Scrolls to and marks the matching words from a search */
  findText: (query: string) => void;
}

export interface PageEditorProps {
  /** What a screen reader calls the text */
  label: string;
  /** The Markdown of the page. The editor shows every change to it. */
  value: string;
  /** Has to give the new text back as `value` */
  onChange: (markdown: string) => void;
  placeholder?: string;
  /** For a few lines among other things: lower, and with the toolbar below */
  compact?: boolean;
  /** Puts the cursor at the end, or where someone clicked */
  autoFocus?: boolean | { x: number; y: number };
  /** Token from `markInputOpening` so letters typed while opening land in the editor */
  openingToken?: number;
  readOnly?: boolean;
  todayKey: string;
  /** The page itself, which is not worth a link */
  pageId?: string;
  /** The item itself (in item notes), which is not worth a link */
  itemId?: string;
  spaceId?: string | null;
  spaces?: readonly SpaceWithMeta[];
  templates?: readonly { name: string; contentMd: string }[];
  /** Titles of linked pages that do not exist */
  missingPages?: readonly string[];
  /** Search words to scroll to and highlight when opening from ⌘K */
  find?: string;
  /** Called once `find` has been applied so the URL can drop the one-shot query param. */
  onFindConsumed?: () => void;
  /** Heading text or slug to scroll to when opened via `[[Page#Heading]]`. */
  heading?: string;
  /** Called once `heading` has been applied so the URL can drop the one-shot query param. */
  onHeadingConsumed?: () => void;
  onSave?: () => void;
  /** Without it, links to pages do nothing and are not suggested */
  onOpenPage?: (title: string) => void;
  onOpenItem?: (id: string) => void;
  /** Toggles a linked item when its checklist checkbox is ticked. Defaults to updating the item. */
  onToggleItem?: (item: Item) => void;
  /**
   * Makes an item of a line in a checklist. `addMention` puts the item at the end of that line, and
   * gives back the text of the page with it.
   */
  onMakeItem?: (
    text: string,
    addMention: (id: string, title?: string) => string,
  ) => Promise<unknown>;
  ref?: Ref<PageEditorHandle>;
}

/** Where the cursor was before a switch between the formatted text and Markdown. */
interface Cursor {
  /** Its place in the Markdown */
  place: number;
  /** Without the focus, someone was only reading, so nothing has to scroll to the cursor */
  hadFocus: boolean;
}

interface ModeProps extends PageEditorProps {
  cursor: Cursor | null;
  onSwitch: (cursor: Cursor) => void;
  /** Tracks which `find` value was already applied so toggling Markdown never re-jumps. */
  consumedFindRef: RefObject<string | null>;
  /** Tracks which `heading` value was already applied so toggling Markdown never re-jumps. */
  consumedHeadingRef: RefObject<string | null>;
}

/** Edits a page the way it looks, or as Markdown for those who prefer that. */
export function PageEditor(props: PageEditorProps) {
  const [isMarkdown, setIsMarkdown] = useStoredState(
    "b4-edit-markdown",
    (stored) => stored === true,
  );
  const [cursor, setCursor] = useState<Cursor | null>(null);
  const consumedFindRef = useRef<string | null>(null);
  const consumedHeadingRef = useRef<string | null>(null);
  const Text = isMarkdown ? MarkdownText : FormattedText;
  return (
    <Text
      {...props}
      cursor={cursor}
      consumedFindRef={consumedFindRef}
      consumedHeadingRef={consumedHeadingRef}
      onSwitch={(cursor) => {
        setCursor(cursor);
        setIsMarkdown(!isMarkdown);
      }}
    />
  );
}

function MarkdownButton({ pressed, onClick }: { pressed: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      title={pressed ? "Edit the formatted text" : "Edit as Markdown"}
      onClick={onClick}
      className={TOOL_BUTTON}
    >
      Markdown
    </button>
  );
}

function FormattedText(props: ModeProps) {
  const [live, setLive] = useState<LivePage | null>(null);
  const firstRef = useRef(props);

  // Not while drawing, because React may draw something and then not use it
  useLayoutEffect(() => {
    const { value, placeholder } = firstRef.current;
    const live = new LivePage(value, { placeholder });
    setLive(live);
    return () => live.editor.destroy();
  }, []);

  return live && <LiveText {...props} live={live} />;
}

function LiveText(props: ModeProps & { live: LivePage }) {
  const { live, label, value, readOnly = false, todayKey, templates, onMakeItem } = props;
  const { editor } = live;
  const queryClient = useQueryClient();
  const updateItem = useUpdateItem();
  const [dialog, setDialog] = useState<"link" | "picture" | "viewer" | "item" | null>(null);

  const resolvedSpaces =
    props.spaces ??
    queryClient
      .getQueriesData<BootstrapPayload>({ queryKey: queryKeys.bootstrapPrefix })
      .find(([, data]) => Boolean(data?.spaces))?.[1]?.spaces ??
    [];

  // Keep checklist lines linked to an item in sync with that item's live completion state
  const linkedIdsKey = useEditorState({
    editor,
    selector: ({ editor }) => linkedChecklistItemIds(editor.state.doc).join(","),
  });
  const linkedIds = useMemo(() => (linkedIdsKey ? linkedIdsKey.split(",") : []), [linkedIdsKey]);
  const combineLinked = useCallback(
    (results: { data?: Item | null }[]) =>
      new Map(results.map(({ data }, index) => [linkedIds[index] ?? "", data])),
    [linkedIds],
  );
  const linkedItems = useQueries({
    queries: linkedIds.map((id) => mentionedItemQuery(id)),
    combine: combineLinked,
  });
  const checklistStateKey = useEditorState({
    editor,
    selector: ({ editor }) => {
      const parts: string[] = [];
      editor.state.doc.descendants((node, pos) => {
        if (node.type.name === "taskItem") {
          const id = linkedItemIdOfChecklistNode(node);
          if (id) parts.push(`${pos}:${id}:${node.attrs.checked ? 1 : 0}`);
        }
        return !node.isTextblock;
      });
      return parts.join("|");
    },
  });

  useEffect(() => {
    if (!checklistStateKey || linkedItems.size === 0 || editor.isDestroyed) return;
    const { tr, doc } = editor.state;
    let synced = false;
    doc.descendants((node, pos) => {
      if (node.type.name === "taskItem") {
        const id = linkedItemIdOfChecklistNode(node);
        const item = id ? linkedItems.get(id) : undefined;
        if (item) {
          const shouldBeChecked = Boolean(item.completedAt);
          if (Boolean(node.attrs.checked) !== shouldBeChecked) {
            tr.setNodeMarkup(pos, undefined, { ...node.attrs, checked: shouldBeChecked });
            synced = true;
          }
        }
      }
      return !node.isTextblock;
    });
    if (synced) {
      editor.view.dispatch(
        tr.setMeta("addToHistory", false).setMeta("preventUpdate", true).setMeta("itemSync", true),
      );
    }
  }, [editor, linkedItems, checklistStateKey]);

  const linkedItemsRef = useRef(linkedItems);
  linkedItemsRef.current = linkedItems;
  const valueRef = useRef(value);
  valueRef.current = value;

  useLayoutEffect(() => {
    editor.storage.host.current = {
      placeholder: props.placeholder,
      onChange: props.onChange,
      onOpenPage: props.onOpenPage,
      onJumpHeading: (rawHeading) => {
        const matched = findMarkdownHeading(valueRef.current, rawHeading);
        if (matched) {
          live.goToLine(matched.line);
          return true;
        }
        const stripped = rawHeading.replace(/^#/, "").trim();
        let decoded = stripped;
        try {
          decoded = decodeURIComponent(stripped);
        } catch {
          // keep stripped
        }
        pushToast({ tone: "info", message: `No heading “${decoded}” here.` });
        return true;
      },
      onOpenItem: props.onOpenItem,
      onToggleLinkedItem: (mentionId, checked) => {
        const item = linkedItemsRef.current.get(mentionId);
        if (!item || Boolean(item.completedAt) === checked) return;
        if (props.onToggleItem) {
          props.onToggleItem(item);
        } else {
          updateItem.mutate({
            id: item.id,
            patch: { completedAt: checked ? new Date().toISOString() : null },
          });
        }
      },
      onSave: props.onSave,
      onEditLink: () => setDialog("link"),
      onOpenPicture: () => setDialog("viewer"),
    };
  });
  useLayoutEffect(() => {
    const attributes = { class: "b4-document", "aria-label": label, "aria-multiline": "true" };
    editor.setOptions({ editorProps: { attributes } });
  }, [editor, label]);
  useLayoutEffect(() => {
    if (editor.isEditable === readOnly) editor.setEditable(!readOnly, false);
  }, [editor, readOnly]);
  useLayoutEffect(() => live.show(value), [live, value]);
  useEffect(() => markMissingPages(editor, props.missingPages ?? []), [editor, props.missingPages]);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onFindConsumedRef = useRef(props.onFindConsumed);
  onFindConsumedRef.current = props.onFindConsumed;
  const onHeadingConsumedRef = useRef(props.onHeadingConsumed);
  onHeadingConsumedRef.current = props.onHeadingConsumed;
  useEffect(
    () => () => {
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    },
    [],
  );
  useEffect(() => {
    const query = props.find?.trim();
    if (!query) {
      props.consumedFindRef.current = null;
      return;
    }
    if (props.consumedFindRef.current === query) return;
    props.consumedFindRef.current = query;
    const matched = live.findText(query);
    onFindConsumedRef.current?.();
    if (!matched) return;
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = setTimeout(() => {
      highlightTimerRef.current = null;
      live.clearFind();
    }, 6_000);
  }, [live, props.find, props.consumedFindRef]);
  useEffect(() => {
    const targetHeading = props.heading?.trim();
    if (!targetHeading) {
      props.consumedHeadingRef.current = null;
      return;
    }
    if (props.consumedHeadingRef.current === targetHeading) return;
    props.consumedHeadingRef.current = targetHeading;
    const matched = findMarkdownHeading(valueRef.current, targetHeading);
    if (matched) {
      live.goToLine(matched.line);
    }
    onHeadingConsumedRef.current?.();
  }, [live, props.heading, props.consumedHeadingRef]);

  // Only when the editor appears, so that it does not take the keyboard later
  const firstRef = useRef(props);
  const didAutoFocusRef = useRef(false);
  useLayoutEffect(() => {
    const { cursor, autoFocus, openingToken } = firstRef.current;
    if (cursor) {
      live.goToPlace(cursor.place, { scrollIntoView: cursor.hadFocus });
      return;
    }
    if (!autoFocus) return;
    if (!didAutoFocusRef.current) {
      didAutoFocusRef.current = true;
      live.focusAt(autoFocus);
      if (openingToken !== undefined) {
        const typed = consumeBufferedInput(openingToken);
        if (typed && !firstRef.current.readOnly) {
          const { view } = live.editor;
          view.dispatch(view.state.tr.insertText(typed));
        }
      }
    } else {
      live.editor.view.focus();
    }
  }, [live]);

  useImperativeHandle(props.ref, () => ({
    focus: () => live.goToPlace(0),
    goToLine: (line) => live.goToLine(line),
    findText: (query) => void live.findText(query),
  }));

  async function makeItem(line: CurrentLine) {
    const mention = live.mentionAt(line);
    await onMakeItem?.(line.text, mention.add).finally(mention.stop);
  }

  const canLinkPages = Boolean(props.onOpenPage);
  const canLinkItems = Boolean(props.onOpenItem);
  const blocks = useMemo(
    () =>
      insertableBlocks({
        todayKey,
        canLinkPages,
        onLinkItem: canLinkItems ? () => setDialog("item") : undefined,
        onAddPicture: () => setDialog("picture"),
      }),
    [todayKey, canLinkPages, canLinkItems],
  );
  const pageTemplates = useMemo(() => (templates ? templateBlocks(templates) : []), [templates]);
  const openPicture = dialog === "viewer" && selectedPicture(editor.state);
  const suggestedBlocks = useMemo(() => [...STYLES, ...blocks], [blocks]);
  const moreBlocks = useMemo(() => [...CALLOUTS, ...pageTemplates], [pageTemplates]);

  return (
    <EditorFrame
      compact={props.compact}
      toolbar={
        !readOnly && (
          <Toolbar
            editor={editor}
            blocks={blocks}
            templates={pageTemplates}
            linkedItems={linkedItems}
            onEditLink={() => setDialog("link")}
            onEditPicture={() => setDialog("picture")}
            onOpenPicture={() => setDialog("viewer")}
            onMakeItem={onMakeItem && ((line) => void makeItem(line))}
          >
            <MarkdownButton
              pressed={false}
              onClick={() => props.onSwitch({ place: live.place, hadFocus: editor.isFocused })}
            />
          </Toolbar>
        )
      }
    >
      <EditorContent editor={editor} />
      <Suggestions
        editor={editor}
        blocks={suggestedBlocks}
        moreBlocks={moreBlocks}
        links={
          canLinkPages || canLinkItems
            ? {
                canLinkPages,
                canLinkItems,
                currentPageId: props.pageId,
                currentItemId: props.itemId,
                spaceId: props.spaceId,
                spaces: resolvedSpaces,
              }
            : null
        }
      />
      {dialog === "link" && <LinkDialog editor={editor} onClose={() => setDialog(null)} />}
      {dialog === "picture" && <PictureDialog editor={editor} onClose={() => setDialog(null)} />}
      {dialog === "item" && (
        <PickItemDialog
          title="Link to an item"
          spaces={resolvedSpaces}
          spaceId={props.spaceId ?? null}
          without={props.itemId ? [props.itemId] : undefined}
          onPick={(item) => {
            editor
              .chain()
              .focus()
              .insertContent([
                { type: "itemMention", attrs: { id: item.id, label: item.title } },
                { type: "text", text: " " },
              ])
              .run();
          }}
          onClose={() => {
            setDialog(null);
            editor.commands.focus();
          }}
        />
      )}
      {openPicture && <PictureViewer picture={openPicture} onClose={() => setDialog(null)} />}
    </EditorFrame>
  );
}

function MarkdownText(props: ModeProps) {
  const { value } = props;
  const textRef = useRef<HTMLTextAreaElement | null>(null);
  const files = useAddFiles({ value, onChange: props.onChange, boxRef: textRef });
  const firstRef = useRef(props);
  const linkSuggestions = useTextareaLinkSuggestions({
    value,
    onChange: props.onChange,
    boxRef: textRef,
    enabled: !props.readOnly,
    config: {
      canLinkPages: Boolean(props.onOpenPage),
      canLinkItems: Boolean(props.onOpenItem),
      currentPageId: props.pageId,
      currentItemId: props.itemId,
      spaceId: props.spaceId,
      spaces: props.spaces,
    },
  });

  const onFindConsumedRef = useRef(props.onFindConsumed);
  onFindConsumedRef.current = props.onFindConsumed;
  const onHeadingConsumedRef = useRef(props.onHeadingConsumed);
  onHeadingConsumedRef.current = props.onHeadingConsumed;
  const valueRef = useRef(value);
  valueRef.current = value;
  const didAutoFocusRef = useRef(false);
  const pendingCursorRef = useRef<number | null>(null);

  useLayoutEffect(() => {
    const { cursor, autoFocus, find, heading, openingToken } = firstRef.current;
    const text = textRef.current;
    if (find?.trim() && props.consumedFindRef.current !== find.trim()) return;
    if (heading?.trim() && props.consumedHeadingRef.current !== heading.trim()) return;
    if (cursor) {
      putCursor(text, cursor.place, { preventScroll: !cursor.hadFocus });
      return;
    }
    if (!autoFocus) return;
    if (!didAutoFocusRef.current) {
      didAutoFocusRef.current = true;
      putCursor(text, text?.value.length ?? 0);
      if (openingToken !== undefined) {
        const typed = consumeBufferedInput(openingToken);
        if (typed && !firstRef.current.readOnly) {
          const next = firstRef.current.value + typed;
          pendingCursorRef.current = next.length;
          firstRef.current.onChange(next);
        }
      }
    } else {
      text?.focus();
    }
  }, [props.consumedFindRef, props.consumedHeadingRef]);
  useLayoutEffect(() => {
    const at = pendingCursorRef.current;
    if (at === null || value.length < at) return;
    pendingCursorRef.current = null;
    const text = textRef.current;
    if (text) {
      text.setSelectionRange(at, at);
      text.focus();
    }
  }, [value]);
  useEffect(() => {
    const query = props.find?.trim();
    if (!query) {
      props.consumedFindRef.current = null;
      return;
    }
    if (props.consumedFindRef.current === query) return;
    props.consumedFindRef.current = query;
    selectMatchInTextarea(textRef.current, query);
    onFindConsumedRef.current?.();
  }, [props.find, props.consumedFindRef]);
  useEffect(() => {
    const targetHeading = props.heading?.trim();
    if (!targetHeading) {
      props.consumedHeadingRef.current = null;
      return;
    }
    if (props.consumedHeadingRef.current === targetHeading) return;
    props.consumedHeadingRef.current = targetHeading;
    const matched = findMarkdownHeading(valueRef.current, targetHeading);
    if (matched) {
      const before = valueRef.current.split("\n").slice(0, Math.max(0, matched.line - 1));
      const offset = before.length === 0 ? 0 : before.join("\n").length + 1;
      putCursor(textRef.current, offset);
    }
    onHeadingConsumedRef.current?.();
  }, [props.heading, props.consumedHeadingRef]);
  useImperativeHandle(props.ref, () => ({
    focus: () => putCursor(textRef.current, 0),
    goToLine: (line) =>
      putCursor(textRef.current, value.split("\n").slice(0, line).join("\n").length),
    findText: (query) => selectMatchInTextarea(textRef.current, query),
  }));

  function onSwitch() {
    const text = textRef.current;
    const place = text?.selectionStart ?? 0;
    props.onSwitch({ place, hadFocus: text !== null && text === document.activeElement });
  }

  return (
    <EditorFrame
      compact={props.compact}
      toolbar={
        <ToolbarFrame>
          <span className="mr-auto px-1.5 font-mono text-2xs text-ink-muted">
            **bold** &nbsp;- list &nbsp;- [ ] checkbox
          </span>
          {!props.readOnly && <AddFilesButton files={files} />}
          <MarkdownButton pressed onClick={onSwitch} />
        </ToolbarFrame>
      }
    >
      <AutoGrowTextarea
        ref={textRef}
        aria-label={`${props.label}, as Markdown`}
        value={value}
        readOnly={props.readOnly}
        placeholder={props.placeholder}
        {...(props.readOnly ? {} : { ...files.dropZone, onPaste: files.onPaste })}
        onChange={(event) => {
          props.onChange(event.target.value);
          linkSuggestions.syncCaret(event.currentTarget);
        }}
        onSelect={(event) => linkSuggestions.syncCaret(event.currentTarget)}
        onClick={(event) => linkSuggestions.syncCaret(event.currentTarget)}
        onBlur={linkSuggestions.onBlur}
        onKeyDown={(event) => {
          if (linkSuggestions.onKeyDown(event)) return;
          if (
            (event.metaKey || event.ctrlKey) &&
            !event.altKey &&
            !event.shiftKey &&
            resolveShortcutKey(event) === "s"
          ) {
            event.preventDefault();
            props.onSave?.();
          }
          continueListOnEnter(event);
        }}
        className={`font-mono text-compact leading-relaxed ${
          props.compact
            ? "min-h-24 *:p-3.5 after:p-3.5"
            : "min-h-80 *:p-4 after:p-4 sm:*:px-6 sm:after:px-6"
        }`}
      />
      {linkSuggestions.popover}
    </EditorFrame>
  );
}

function putCursor(text: HTMLTextAreaElement | null, place: number, options?: FocusOptions): void {
  text?.setSelectionRange(place, place);
  // Browsers scroll to the cursor when the text gets the focus, not when the cursor moves
  text?.blur();
  text?.focus(options);
}

function selectMatchInTextarea(text: HTMLTextAreaElement | null, query: string): void {
  if (!text) return;
  const words = searchWords(query);
  const hit = words.length > 0 ? findWords(text.value, words)[0] : undefined;
  const from = hit ? hit.from : text.value.toLowerCase().indexOf(query.trim().toLowerCase());
  const to = hit ? hit.to : from >= 0 ? from + query.trim().length : -1;
  if (from < 0 || to < 0) return;
  text.setSelectionRange(from, to);
  text.blur();
  text.focus();
}

function EditorFrame(props: { compact?: boolean; toolbar: ReactNode; children: ReactNode }) {
  const toolbar = props.toolbar && (
    <div
      className={`@container sticky z-20 border-border-subtle bg-surface-elevated p-1.5 ${
        props.compact
          ? "-bottom-(--page-space) rounded-b-lg border-t"
          : "-top-(--page-space) rounded-t-lg border-b"
      }`}
    >
      {props.toolbar}
    </div>
  );
  return (
    <div className="rounded-lg border border-border-subtle bg-surface-elevated focus-within:border-border-strong">
      {!props.compact && toolbar}
      <div
        className={`relative ${
          props.compact
            ? "text-sm [&_.ProseMirror]:min-h-24 [&_.ProseMirror]:p-3.5"
            : "text-prose [&_.ProseMirror]:min-h-80 [&_.ProseMirror]:p-4 sm:[&_.ProseMirror]:px-6"
        }`}
      >
        {props.children}
      </div>
      {props.compact && toolbar}
    </div>
  );
}

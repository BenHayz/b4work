import type { BootstrapPayload, Item, SpaceWithMeta } from "@b4work/contracts";
import { findWords, searchWords } from "@b4work/contracts/searchWords";
import { findMarkdownHeading } from "@b4work/contracts/wikiLinks";
import { countMarkdownWords, countWords, type TextLengthCount } from "@b4work/contracts/words";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { TextSelection } from "@tiptap/pm/state";
import { EditorContent, useEditorState } from "@tiptap/react";
import {
  type KeyboardEvent,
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
import { api } from "../lib/api.ts";
import { continueListOnEnter } from "../lib/markdownEditing.ts";
import { mentionedItemQuery } from "../lib/mentions.ts";
import { isApplePlatform } from "../lib/platform.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { consumeBufferedInput } from "../lib/shortcutState.ts";
import { hasMod, matchesShortcut, resolveShortcutKey } from "../lib/shortcuts.ts";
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
import { isModalOpen } from "../ui/useModal.ts";
import { CALLOUTS, insertableBlocks, STYLES, templateBlocks } from "./blocks.ts";
import { EditorFindBar } from "./EditorFindBar.tsx";
import { registerEditorFind } from "./editorFindRegistry.ts";
import { registerEditorLink } from "./editorLinkRegistry.ts";
import { registerEditorHistory } from "./editorUndoRegistry.ts";
import { LinkDialog } from "./LinkDialog.tsx";
import { linkAtCursor } from "./links.ts";
import { type CurrentLine, linkedChecklistItemIds, linkedItemIdOfChecklistNode } from "./lists.ts";
import { LivePage } from "./livePage.ts";
import { markMissingPages } from "./missingPages.ts";
import { PictureDialog } from "./PictureDialog.tsx";
import { selectedPicture } from "./pictures.ts";
import { Suggestions } from "./Suggestions.tsx";
import {
  clearEditorSearch,
  findTextRanges,
  getEditorSearchState,
  replaceAllMatches,
  replaceCurrentMatch,
  setEditorSearch,
  stepEditorSearch,
} from "./searchReplace.ts";
import { typedText } from "./suggest.ts";
import { Toolbar, ToolbarFrame } from "./Toolbar.tsx";

export interface PageEditorHandle {
  /** Puts the cursor at the start */
  focus: () => void;
  /** Shows a line of the Markdown, such as a heading */
  goToLine: (line: number) => void;
  /** Scrolls to and marks the matching words from a search */
  findText: (query: string) => void;
  /** Opens the inline Find & replace bar and focuses its Find field */
  openFind: () => void;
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
  onSave?: () => unknown;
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
  /** Called when the non-empty text selection changes, or with `null` when collapsed. */
  onSelectionChange?: (selection: TextLengthCount | null) => void;
  ref?: Ref<PageEditorHandle>;
}

/** Where the cursor was before a switch between the formatted text and Markdown. */
interface Cursor {
  /** Its place in the Markdown */
  place: number;
  /** Without the focus, someone was only reading, so nothing has to scroll to the cursor */
  hadFocus: boolean;
}

interface SharedFindState {
  isOpen: boolean;
  focusTick: number;
  query: string;
  replacement: string;
  matchCase: boolean;
  statusMessage: string | null;
  open: (selectedText?: string) => void;
  close: () => void;
  setQuery: (query: string) => void;
  setReplacement: (replacement: string) => void;
  toggleMatchCase: () => void;
  setStatusMessage: (message: string | null) => void;
}

interface ModeProps extends PageEditorProps {
  cursor: Cursor | null;
  onSwitch: (cursor: Cursor) => void;
  /** Tracks which `find` value was already applied so toggling Markdown never re-jumps. */
  consumedFindRef: RefObject<string | null>;
  /** Tracks which `heading` value was already applied so toggling Markdown never re-jumps. */
  consumedHeadingRef: RefObject<string | null>;
  findState: SharedFindState;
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
  const [isFindOpen, setIsFindOpen] = useState(false);
  const [findFocusTick, setFindFocusTick] = useState(0);
  const [findQuery, setFindQuery] = useState("");
  const [replaceText, setReplaceText] = useState("");
  const [matchCase, setMatchCase] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const openFind = useCallback((selectedText?: string) => {
    const picked = selectedText?.trim() ?? "";
    if (picked && !picked.includes("\n") && picked.length <= 100) {
      setFindQuery(picked);
    }
    setStatusMessage(null);
    setIsFindOpen(true);
    setFindFocusTick((tick) => tick + 1);
  }, []);

  const closeFind = useCallback(() => {
    setIsFindOpen(false);
    setStatusMessage(null);
  }, []);

  const setQuery = useCallback((query: string) => {
    setFindQuery(query);
    setStatusMessage(null);
  }, []);

  const setReplacement = useCallback((replacement: string) => {
    setReplaceText(replacement);
    setStatusMessage(null);
  }, []);

  const toggleMatchCase = useCallback(() => {
    setMatchCase((prev) => !prev);
    setStatusMessage(null);
  }, []);

  const findState = useMemo<SharedFindState>(
    () => ({
      isOpen: isFindOpen,
      focusTick: findFocusTick,
      query: findQuery,
      replacement: replaceText,
      matchCase,
      statusMessage,
      open: openFind,
      close: closeFind,
      setQuery,
      setReplacement,
      toggleMatchCase,
      setStatusMessage,
    }),
    [
      isFindOpen,
      findFocusTick,
      findQuery,
      replaceText,
      matchCase,
      statusMessage,
      openFind,
      closeFind,
      setQuery,
      setReplacement,
      toggleMatchCase,
    ],
  );
  const Text = isMarkdown ? MarkdownText : FormattedText;
  return (
    <Text
      {...props}
      cursor={cursor}
      consumedFindRef={consumedFindRef}
      consumedHeadingRef={consumedHeadingRef}
      findState={findState}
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
  const {
    live,
    label,
    value,
    readOnly = false,
    todayKey,
    templates,
    onMakeItem,
    findState,
  } = props;
  const { editor } = live;
  const queryClient = useQueryClient();
  const updateItem = useUpdateItem();
  const [dialog, setDialog] = useState<"link" | "picture" | "viewer" | "item" | null>(null);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const onSelectionChangeRef = useRef(props.onSelectionChange);
  onSelectionChangeRef.current = props.onSelectionChange;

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
  const linkedPositionsKey = useEditorState({
    editor,
    selector: ({ editor }) => {
      const parts: string[] = [];
      editor.state.doc.descendants((node, pos) => {
        if (node.type.name === "taskItem") {
          const id = linkedItemIdOfChecklistNode(node);
          if (id) parts.push(`${pos}:${id}`);
        }
        return !node.isTextblock;
      });
      return parts.join("|");
    },
  });
  const linkedItemsRef = useRef(linkedItems);
  linkedItemsRef.current = linkedItems;
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const onToggleItemRef = useRef(props.onToggleItem);
  onToggleItemRef.current = props.onToggleItem;
  const valueRef = useRef(value);
  valueRef.current = value;

  const pendingLinkedTogglesRef = useRef(new Map<string, boolean>());
  const inFlightLinkedFetchesRef = useRef(new Set<string>());
  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!linkedPositionsKey || linkedItems.size === 0 || editor.isDestroyed) return;
    live.syncLinkedCheckboxes(linkedItems, {
      persist: !readOnly,
      skipIds: pendingLinkedTogglesRef.current,
    });
  }, [live, editor, linkedItems, linkedPositionsKey, readOnly]);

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
        const applyToggle = (item: Item, targetChecked: boolean) => {
          if (Boolean(item.completedAt) === targetChecked) return;
          if (onToggleItemRef.current) {
            onToggleItemRef.current(item);
          } else {
            updateItem.mutate({
              id: item.id,
              patch: { completedAt: targetChecked ? new Date().toISOString() : null },
            });
          }
        };

        const item = linkedItemsRef.current.get(mentionId);
        if (item === null) return;
        if (item) {
          pendingLinkedTogglesRef.current.delete(mentionId);
          applyToggle(item, checked);
          return;
        }

        // Linked item is still loading: remember the latest requested state and fetch right away
        // instead of silently dropping the user's checkbox toggle.
        pendingLinkedTogglesRef.current.set(mentionId, checked);
        if (inFlightLinkedFetchesRef.current.has(mentionId)) return;
        inFlightLinkedFetchesRef.current.add(mentionId);
        const fetchMentioned = () =>
          queryClient
            .fetchQuery(mentionedItemQuery(mentionId))
            .then(({ items }) => items[0] ?? null)
            .catch(() => null);
        const load =
          mentionId.length > 8
            ? api
                .getItem(mentionId)
                .then(({ item: loaded }) => loaded)
                .catch(fetchMentioned)
            : fetchMentioned();
        void load.then((loaded) => {
          inFlightLinkedFetchesRef.current.delete(mentionId);
          const desired = pendingLinkedTogglesRef.current.get(mentionId);
          pendingLinkedTogglesRef.current.delete(mentionId);
          if (!isMountedRef.current || desired === undefined) return;
          if (loaded) {
            applyToggle(loaded, desired);
          } else if (linkedItemsRef.current.size > 0) {
            live.syncLinkedCheckboxes(linkedItemsRef.current, {
              persist: !readOnlyRef.current,
              skipIds: pendingLinkedTogglesRef.current,
            });
          }
        });
      },
      onSave: props.onSave
        ? () => {
            void Promise.resolve(props.onSave?.()).catch(() => {});
          }
        : undefined,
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
  useLayoutEffect(() => {
    if (live.show(value) && linkedItemsRef.current.size > 0) {
      live.syncLinkedCheckboxes(linkedItemsRef.current, {
        persist: !readOnlyRef.current,
        skipIds: pendingLinkedTogglesRef.current,
      });
    }
  }, [live, value]);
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

  // Live selection word count for Pages
  const selectionCount = useEditorState({
    editor,
    selector: ({ editor }): TextLengthCount | null => {
      const { from, to, empty } = editor.state.selection;
      if (empty) return null;
      const selected = editor.state.doc.textBetween(from, to, "\n", (node) => {
        if (node.type.name === "pageLink")
          return String(node.attrs.label || node.attrs.target || "");
        if (node.type.name === "itemMention") return String(node.attrs.label || "");
        if (node.type.name === "hardBreak") return "\n";
        return "";
      });
      const normalized = selected.replace(/\s+/g, " ").trim();
      if (!normalized) return null;
      return { words: countWords(selected), characters: normalized.length };
    },
    equalityFn: (a, b) => a?.words === b?.words && a?.characters === b?.characters,
  });

  useEffect(() => {
    onSelectionChangeRef.current?.(selectionCount);
  }, [selectionCount]);

  useEffect(() => () => onSelectionChangeRef.current?.(null), []);

  // Live Find & replace match counts from the EditorSearch ProseMirror plugin
  const searchCounts = useEditorState({
    editor,
    selector: ({ editor }) => {
      const search = getEditorSearchState(editor.state);
      return {
        activeMatch: search.currentIndex >= 0 ? search.currentIndex + 1 : 0,
        totalMatches: search.matches.length,
      };
    },
    equalityFn: (a, b) => a?.activeMatch === b?.activeMatch && a?.totalMatches === b?.totalMatches,
  });

  useLayoutEffect(() => {
    if (findState.isOpen) {
      live.clearFind();
      setEditorSearch(editor, {
        active: true,
        query: findState.query,
        matchCase: findState.matchCase,
      });
    } else {
      clearEditorSearch(editor);
    }
  }, [editor, live, findState.isOpen, findState.query, findState.matchCase]);

  const openFindFromEditor = useCallback(() => {
    const { from, to, empty } = editor.state.selection;
    const picked = empty ? "" : editor.state.doc.textBetween(from, to, "\n");
    findState.open(picked);
  }, [editor, findState]);

  const closeFindToEditor = useCallback(() => {
    const shouldRestoreFocus = Boolean(
      document.activeElement instanceof Node && frameRef.current?.contains(document.activeElement),
    );
    const search = getEditorSearchState(editor.state);
    const active = search.matches[search.currentIndex];
    findState.close();
    clearEditorSearch(editor);
    if (!editor.isDestroyed && shouldRestoreFocus) {
      if (active) {
        const { doc, tr } = editor.view.state;
        const max = doc.content.size;
        const from = Math.min(active.from, max);
        const to = Math.min(active.to, max);
        editor.view.dispatch(tr.setSelection(TextSelection.create(doc, from, to)).scrollIntoView());
      }
      editor.view.focus();
    }
  }, [editor, findState]);

  const findOpenRef = useRef(findState.isOpen);
  findOpenRef.current = findState.isOpen;
  const setFindStatusRef = useRef(findState.setStatusMessage);
  setFindStatusRef.current = findState.setStatusMessage;
  const openFindRef = useRef(openFindFromEditor);
  openFindRef.current = openFindFromEditor;

  useEffect(() => {
    return registerEditorFind({
      getContainer: () => frameRef.current,
      open: () => openFindRef.current(),
      step: (forward) => {
        if (!findOpenRef.current) return false;
        stepEditorSearch(editor, forward);
        return true;
      },
      isOpen: () => findOpenRef.current,
    });
  }, [editor]);

  useEffect(() => {
    return registerEditorHistory({
      getContainer: () => frameRef.current,
      run: (direction) => {
        const container = frameRef.current;
        const active = document.activeElement;
        if (!container || !(active instanceof Node) || !container.contains(active)) {
          return "unmatched";
        }
        if (isModalOpen()) return "unmatched";
        if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
          return "native";
        }
        const inEditorCanvas =
          editor.isFocused ||
          (active instanceof Element && active.closest(".ProseMirror") !== null);
        const inFindBarControls =
          active instanceof Element && active.closest('[data-find-bar="editor"]') !== null;
        if (!inEditorCanvas && !inFindBarControls) return "unmatched";
        if (editor.isDestroyed || readOnlyRef.current) return "handled";
        if (direction === "undo") editor.commands.undo();
        else editor.commands.redo();
        if (findOpenRef.current) setFindStatusRef.current(null);
        return "handled";
      },
    });
  }, [editor]);

  useEffect(() => {
    return registerEditorLink({
      getContainer: () => frameRef.current,
      tryOpenLink: () => {
        if (editor.isDestroyed || !editor.isEditable || readOnlyRef.current || isModalOpen()) {
          return false;
        }
        const active = document.activeElement;
        if (!(active instanceof Element) || active.closest(".ProseMirror") === null) {
          return false;
        }
        if (editor.state.selection.empty && !linkAtCursor(editor)) return false;
        setDialog("link");
        return true;
      },
    });
  }, [editor]);

  useImperativeHandle(props.ref, () => ({
    focus: () => live.goToPlace(0),
    goToLine: (line) => live.goToLine(line),
    findText: (query) => void live.findText(query),
    openFind: () => openFindFromEditor(),
  }));

  function onFrameKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing) return;
    if (
      findState.isOpen &&
      event.key === "Escape" &&
      !event.defaultPrevented &&
      !isModalOpen() &&
      !typedText(editor.state)
    ) {
      event.preventDefault();
      event.stopPropagation();
      closeFindToEditor();
      return;
    }
    const key = resolveShortcutKey(event);
    if (hasMod(event) && !event.altKey && !event.shiftKey && key === "f") {
      event.preventDefault();
      event.stopPropagation();
      openFindFromEditor();
      return;
    }
    if (findState.isOpen && hasMod(event) && !event.altKey && key === "g") {
      event.preventDefault();
      event.stopPropagation();
      stepEditorSearch(editor, !event.shiftKey);
    }
  }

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
      frameRef={frameRef}
      compact={props.compact}
      onKeyDown={onFrameKeyDown}
      findBar={
        findState.isOpen && (
          <EditorFindBar
            query={findState.query}
            replacement={findState.replacement}
            matchCase={findState.matchCase}
            activeMatch={searchCounts.activeMatch}
            totalMatches={searchCounts.totalMatches}
            statusMessage={findState.statusMessage}
            readOnly={readOnly}
            focusTick={findState.focusTick}
            onQueryChange={findState.setQuery}
            onReplacementChange={findState.setReplacement}
            onToggleMatchCase={findState.toggleMatchCase}
            onNext={() => stepEditorSearch(editor, true)}
            onPrevious={() => stepEditorSearch(editor, false)}
            onReplace={() => {
              if (replaceCurrentMatch(editor, findState.replacement)) {
                findState.setStatusMessage("1 replaced");
              }
            }}
            onReplaceAll={() => {
              const count = replaceAllMatches(editor, findState.replacement);
              if (count > 0) findState.setStatusMessage(`${count} replaced`);
            }}
            onUndo={() => {
              editor.commands.undo();
              findState.setStatusMessage(null);
            }}
            onRedo={() => {
              editor.commands.redo();
              findState.setStatusMessage(null);
            }}
            onClose={closeFindToEditor}
          />
        )
      }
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

interface MarkdownUndoEntry {
  before: string;
  after: string;
  beforeSel: readonly [number, number];
  afterSel: readonly [number, number];
}

function MarkdownText(props: ModeProps) {
  const { value, findState } = props;
  const textRef = useRef<HTMLTextAreaElement | null>(null);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const files = useAddFiles({ value, onChange: props.onChange, boxRef: textRef });
  const firstRef = useRef(props);
  const onSelectionChangeRef = useRef(props.onSelectionChange);
  onSelectionChangeRef.current = props.onSelectionChange;
  const lastSelectionRef = useRef<TextLengthCount | null>(null);
  const replaceUndoRef = useRef<MarkdownUndoEntry[]>([]);
  const replaceRedoRef = useRef<MarkdownUndoEntry[]>([]);
  const preferFromRef = useRef<number | null>(null);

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

  const matches = useMemo(
    () =>
      findState.isOpen && findState.query
        ? findTextRanges(value, findState.query, findState.matchCase)
        : [],
    [findState.isOpen, findState.query, findState.matchCase, value],
  );
  const [currentIndex, setCurrentIndex] = useState(-1);

  useEffect(() => {
    if (!findState.isOpen || matches.length === 0) {
      setCurrentIndex(-1);
      preferFromRef.current = null;
      return;
    }
    const preferFrom = preferFromRef.current ?? textRef.current?.selectionStart ?? 0;
    preferFromRef.current = null;
    const atOrAfter = matches.findIndex((match) => match.from >= preferFrom);
    setCurrentIndex(atOrAfter >= 0 ? atOrAfter : 0);
  }, [findState.isOpen, matches]);

  const activeIndex =
    matches.length === 0
      ? -1
      : currentIndex >= 0 && currentIndex < matches.length
        ? currentIndex
        : 0;

  const syncSelection = useCallback((el: HTMLTextAreaElement | null) => {
    const start = el?.selectionStart ?? 0;
    const end = el?.selectionEnd ?? 0;
    let next: TextLengthCount | null = null;
    if (el && start !== end) {
      const slice = el.value.slice(start, end);
      if (slice.trim()) next = countMarkdownWords(slice);
    }
    const prev = lastSelectionRef.current;
    if (prev?.words === next?.words && prev?.characters === next?.characters) return;
    lastSelectionRef.current = next;
    onSelectionChangeRef.current?.(next);
  }, []);

  useEffect(() => () => onSelectionChangeRef.current?.(null), []);

  const stepMatches = useCallback(
    (forward: boolean) => {
      if (matches.length === 0) return;
      setCurrentIndex((prev) => {
        const start = prev >= 0 && prev < matches.length ? prev : 0;
        return (start + (forward ? 1 : -1) + matches.length) % matches.length;
      });
    },
    [matches.length],
  );

  const openFindFromTextarea = useCallback(() => {
    const text = textRef.current;
    const picked =
      text && text.selectionStart !== text.selectionEnd
        ? text.value.slice(text.selectionStart, text.selectionEnd)
        : "";
    findState.open(picked);
  }, [findState]);

  const closeFindToTextarea = useCallback(() => {
    const shouldRestoreFocus = Boolean(
      document.activeElement instanceof Node && frameRef.current?.contains(document.activeElement),
    );
    const active = activeIndex >= 0 ? matches[activeIndex] : undefined;
    findState.close();
    const text = textRef.current;
    if (!text || !shouldRestoreFocus) return;
    if (active) {
      text.setSelectionRange(active.from, active.to);
    }
    text.focus();
  }, [activeIndex, findState, matches]);

  const pushMarkdownReplace = useCallback(
    (nextValue: string, afterSel: readonly [number, number]) => {
      const text = textRef.current;
      const beforeSel: readonly [number, number] = [
        text?.selectionStart ?? 0,
        text?.selectionEnd ?? 0,
      ];
      replaceUndoRef.current = [
        ...replaceUndoRef.current.slice(-49),
        { before: value, after: nextValue, beforeSel, afterSel },
      ];
      replaceRedoRef.current = [];
      props.onChange(nextValue);
    },
    [props, value],
  );

  const undoMarkdownReplace = useCallback((): boolean => {
    const top = replaceUndoRef.current.at(-1);
    if (!top || top.after !== value) return false;
    replaceUndoRef.current = replaceUndoRef.current.slice(0, -1);
    replaceRedoRef.current = [...replaceRedoRef.current.slice(-49), top];
    preferFromRef.current = top.beforeSel[0];
    findState.setStatusMessage(null);
    props.onChange(top.before);
    return true;
  }, [findState, props, value]);

  const redoMarkdownReplace = useCallback((): boolean => {
    const top = replaceRedoRef.current.at(-1);
    if (!top || top.before !== value) return false;
    replaceRedoRef.current = replaceRedoRef.current.slice(0, -1);
    replaceUndoRef.current = [...replaceUndoRef.current.slice(-49), top];
    preferFromRef.current = top.afterSel[0];
    findState.setStatusMessage(null);
    props.onChange(top.after);
    return true;
  }, [findState, props, value]);

  const replaceCurrentInMarkdown = useCallback(() => {
    if (props.readOnly) return;
    const match = activeIndex >= 0 ? matches[activeIndex] : undefined;
    if (!match) return;
    const nextValue = value.slice(0, match.from) + findState.replacement + value.slice(match.to);
    const afterPos = match.from + findState.replacement.length;
    preferFromRef.current = afterPos;
    pushMarkdownReplace(nextValue, [afterPos, afterPos]);
    findState.setStatusMessage("1 replaced");
  }, [activeIndex, findState, matches, props.readOnly, pushMarkdownReplace, value]);

  const replaceAllInMarkdown = useCallback(() => {
    if (props.readOnly || matches.length === 0) return;
    let nextValue = "";
    let cursorPos = 0;
    for (const match of matches) {
      nextValue += value.slice(cursorPos, match.from) + findState.replacement;
      cursorPos = match.to;
    }
    nextValue += value.slice(cursorPos);
    preferFromRef.current = 0;
    pushMarkdownReplace(nextValue, [0, 0]);
    findState.setStatusMessage(`${matches.length} replaced`);
  }, [findState, matches, props.readOnly, pushMarkdownReplace, value]);

  const findOpenRef = useRef(findState.isOpen);
  findOpenRef.current = findState.isOpen;
  const openFindRef = useRef(openFindFromTextarea);
  openFindRef.current = openFindFromTextarea;
  const stepMatchesRef = useRef(stepMatches);
  stepMatchesRef.current = stepMatches;
  const undoMarkdownReplaceRef = useRef(undoMarkdownReplace);
  undoMarkdownReplaceRef.current = undoMarkdownReplace;
  const redoMarkdownReplaceRef = useRef(redoMarkdownReplace);
  redoMarkdownReplaceRef.current = redoMarkdownReplace;
  const readOnlyRef = useRef(Boolean(props.readOnly));
  readOnlyRef.current = Boolean(props.readOnly);

  useEffect(() => {
    return registerEditorFind({
      getContainer: () => frameRef.current,
      open: () => openFindRef.current(),
      step: (forward) => {
        if (!findOpenRef.current) return false;
        stepMatchesRef.current(forward);
        return true;
      },
      isOpen: () => findOpenRef.current,
    });
  }, []);

  useEffect(() => {
    return registerEditorHistory({
      getContainer: () => frameRef.current,
      run: (direction) => {
        const container = frameRef.current;
        const active = document.activeElement;
        if (!container || !(active instanceof Node) || !container.contains(active)) {
          return "unmatched";
        }
        if (isModalOpen()) return "unmatched";
        if (active === textRef.current) {
          if (readOnlyRef.current) return "handled";
          const applied =
            direction === "undo"
              ? undoMarkdownReplaceRef.current()
              : redoMarkdownReplaceRef.current();
          return applied ? "handled" : "native";
        }
        if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
          return "native";
        }
        if (active instanceof Element && active.closest('[data-find-bar="editor"]') !== null) {
          if (!readOnlyRef.current) {
            if (direction === "undo") void undoMarkdownReplaceRef.current();
            else void redoMarkdownReplaceRef.current();
          }
          return "handled";
        }
        return "unmatched";
      },
    });
  }, []);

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
    openFind: () => openFindFromTextarea(),
  }));

  function onSwitch() {
    const text = textRef.current;
    const place = text?.selectionStart ?? 0;
    props.onSwitch({ place, hadFocus: text !== null && text === document.activeElement });
  }

  function onFrameKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing) return;
    if (findState.isOpen && event.key === "Escape" && !event.defaultPrevented && !isModalOpen()) {
      event.preventDefault();
      event.stopPropagation();
      closeFindToTextarea();
      return;
    }
    const key = resolveShortcutKey(event);
    if (hasMod(event) && !event.altKey && !event.shiftKey && key === "f") {
      event.preventDefault();
      event.stopPropagation();
      openFindFromTextarea();
      return;
    }
    if (findState.isOpen && hasMod(event) && !event.altKey && key === "g") {
      event.preventDefault();
      event.stopPropagation();
      stepMatches(!event.shiftKey);
    }
  }

  return (
    <EditorFrame
      frameRef={frameRef}
      compact={props.compact}
      onKeyDown={onFrameKeyDown}
      findBar={
        findState.isOpen && (
          <EditorFindBar
            query={findState.query}
            replacement={findState.replacement}
            matchCase={findState.matchCase}
            activeMatch={activeIndex >= 0 ? activeIndex + 1 : 0}
            totalMatches={matches.length}
            statusMessage={findState.statusMessage}
            readOnly={props.readOnly}
            focusTick={findState.focusTick}
            onQueryChange={findState.setQuery}
            onReplacementChange={findState.setReplacement}
            onToggleMatchCase={findState.toggleMatchCase}
            onNext={() => stepMatches(true)}
            onPrevious={() => stepMatches(false)}
            onReplace={replaceCurrentInMarkdown}
            onReplaceAll={replaceAllInMarkdown}
            onUndo={() => {
              void undoMarkdownReplace();
            }}
            onRedo={() => {
              void redoMarkdownReplace();
            }}
            onClose={closeFindToTextarea}
          />
        )
      }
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
        {...linkSuggestions.ariaProps}
        value={value}
        readOnly={props.readOnly}
        placeholder={props.placeholder}
        {...(props.readOnly ? {} : { ...files.dropZone, onPaste: files.onPaste })}
        onChange={(event) => {
          replaceRedoRef.current = [];
          props.onChange(event.target.value);
          linkSuggestions.syncCaret(event.currentTarget);
          syncSelection(event.currentTarget);
        }}
        onSelect={(event) => {
          linkSuggestions.syncCaret(event.currentTarget);
          syncSelection(event.currentTarget);
        }}
        onKeyUp={(event) => syncSelection(event.currentTarget)}
        onMouseUp={(event) => syncSelection(event.currentTarget)}
        onClick={(event) => {
          linkSuggestions.syncCaret(event.currentTarget);
          syncSelection(event.currentTarget);
        }}
        onBlur={linkSuggestions.onBlur}
        onKeyDown={(event) => {
          if (linkSuggestions.onKeyDown(event)) return;
          if (matchesShortcut(event, "mod+Z") && undoMarkdownReplace()) {
            event.preventDefault();
            event.stopPropagation();
            return;
          }
          const isRedo =
            matchesShortcut(event, "mod+shift+Z") ||
            (!isApplePlatform() && matchesShortcut(event, "mod+Y"));
          if (isRedo && redoMarkdownReplace()) {
            event.preventDefault();
            event.stopPropagation();
            return;
          }
          if (
            (event.metaKey || event.ctrlKey) &&
            !event.altKey &&
            !event.shiftKey &&
            resolveShortcutKey(event) === "s"
          ) {
            event.preventDefault();
            void Promise.resolve(props.onSave?.()).catch(() => {});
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

function EditorFrame(props: {
  frameRef?: RefObject<HTMLDivElement | null>;
  compact?: boolean;
  toolbar: ReactNode;
  findBar?: ReactNode;
  onKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void;
  children: ReactNode;
}) {
  const bottomToolbar = props.compact && props.toolbar && (
    <div className="@container sticky -bottom-(--page-space) z-20 rounded-b-lg border-t border-border-subtle bg-surface-elevated p-1.5">
      {props.toolbar}
    </div>
  );
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: catches editor shortcuts (⌘F, ⌘G, Esc) bubbling from the text area and toolbar
    <div
      ref={props.frameRef}
      data-editor-frame
      onKeyDown={props.onKeyDown}
      className="rounded-lg border border-border-subtle bg-surface-elevated focus-within:border-border-strong"
    >
      {!props.compact && (props.toolbar || props.findBar) && (
        <div className="@container sticky -top-(--page-space) z-20 rounded-t-lg bg-surface-elevated">
          {props.toolbar && (
            <div className="rounded-t-lg border-b border-border-subtle p-1.5">{props.toolbar}</div>
          )}
          {props.findBar}
        </div>
      )}
      {props.compact && props.findBar && <div className="rounded-t-lg">{props.findBar}</div>}
      <div
        className={`relative ${
          props.compact
            ? "text-sm [&_.ProseMirror]:min-h-24 [&_.ProseMirror]:p-3.5"
            : "text-prose [&_.ProseMirror]:min-h-80 [&_.ProseMirror]:p-4 sm:[&_.ProseMirror]:px-6"
        }`}
      >
        {props.children}
      </div>
      {bottomToolbar}
    </div>
  );
}

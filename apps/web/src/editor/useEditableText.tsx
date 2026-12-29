import { Pencil } from "lucide-react";
import {
  type FocusEvent,
  type KeyboardEvent,
  type ReactNode,
  Suspense,
  useEffect,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { abortInputOpening, clearInputOpening, markInputOpening } from "../lib/shortcutState.ts";
import { useAddFiles } from "../lib/useAddFiles.ts";
import { AddFilesButton } from "../ui/AddFilesButton.tsx";
import { TOOL_BUTTON } from "../ui/buttonStyles.ts";
import { ErrorBoundary } from "../ui/ErrorBoundary.tsx";
import { MarkdownPreview } from "../ui/MarkdownPreview.tsx";
import { LazyPageEditor, prepareEditor } from "./lazyPageEditor.ts";
import type { PageEditorProps } from "./PageEditor.tsx";
import { RawMarkdownRecovery } from "./RawMarkdownRecovery.tsx";

const FRAME =
  "rounded-lg border border-border-subtle bg-surface-elevated hover:border-border-strong";
/** The same as in the editor, so that nothing moves when it opens */
const TEXT = "min-h-24 cursor-text p-3.5 text-sm leading-relaxed";

interface EditableTextOptions
  extends Pick<
    PageEditorProps,
    | "label"
    | "value"
    | "onChange"
    | "todayKey"
    | "pageId"
    | "itemId"
    | "spaceId"
    | "spaces"
    | "onSave"
    | "onOpenPage"
    | "onOpenItem"
    | "onToggleItem"
  > {
  /** What to write, for as long as there is no text */
  placeholder: string;
  /** What screen readers call the empty text, which starts the editor */
  startLabel: string;
  /** The same for the button beside a text */
  editLabel: string;
  /** Called when the keyboard goes elsewhere */
  onLeave?: () => void;
}

/**
 * A text to read, with checkboxes and links that work. A click opens the editor right there, and
 * Escape goes back. `tools` are the buttons for it, which belong near the text.
 */
export function useEditableText(options: EditableTextOptions): {
  text: ReactNode;
  tools: ReactNode;
} {
  const { placeholder, startLabel, editLabel, onLeave, ...editor } = options;
  const { value, onChange, onOpenPage, onOpenItem, onToggleItem } = editor;
  /** Whether the editor is open, and where the cursor goes at first */
  const [editing, setEditing] = useState<{
    cursor: PageEditorProps["autoFocus"];
    openingToken?: number;
  } | null>(null);
  const startRef = useRef<HTMLButtonElement | null>(null);
  const openingTokenRef = useRef<number | null>(null);
  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (openingTokenRef.current !== null) {
        abortInputOpening(openingTokenRef.current);
        openingTokenRef.current = null;
      }
    };
  }, []);

  function startEditing(cursor: PageEditorProps["autoFocus"]): void {
    const token = markInputOpening({
      captureKeys: true,
      onCancel: () => {
        if (openingTokenRef.current === token) {
          openingTokenRef.current = null;
        }
      },
    });
    openingTokenRef.current = token;
    if (LazyPageEditor.isLoaded()) {
      setEditing({ cursor, openingToken: token });
      return;
    }
    // Load before mounting <LazyPageEditor> so React never hits Suspense's 300ms fallback
    // throttle, while the input-opening guard captures any letters typed meanwhile.
    void LazyPageEditor.preload().then(
      () => {
        if (!isMountedRef.current || openingTokenRef.current !== token) return;
        setEditing({ cursor, openingToken: token });
      },
      () => {
        if (!isMountedRef.current || openingTokenRef.current !== token) return;
        clearInputOpening(token);
        openingTokenRef.current = null;
        setEditing({ cursor });
      },
    );
  }

  const files = useAddFiles({ value, onChange });
  const isEmpty = !value.trim();

  const formatted = (
    <div
      {...files.dropZone}
      onPointerEnter={prepareEditor}
      className="rounded-lg data-drop:outline-2 data-drop:outline-accent"
    >
      {isEmpty ? (
        <button
          ref={startRef}
          type="button"
          aria-label={startLabel}
          onFocus={prepareEditor}
          onPaste={files.onPaste}
          onClick={() => startEditing(true)}
          className={`${FRAME} ${TEXT} flex w-full text-left text-ink-muted focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent`}
        >
          {placeholder}
        </button>
      ) : (
        <MarkdownPreview
          markdown={value}
          onChange={onChange}
          onOpenPage={onOpenPage}
          onOpenItem={onOpenItem}
          onToggleItem={onToggleItem}
          linkRemoteImages
          onClickText={(event) => startEditing({ x: event.clientX, y: event.clientY })}
          className={`${FRAME} ${TEXT} text-ink-primary`}
        />
      )}
    </div>
  );
  if (!editing) {
    return {
      text: formatted,
      tools: (
        <>
          <AddFilesButton files={files} />
          {!isEmpty && (
            <button
              ref={startRef}
              type="button"
              aria-label={editLabel}
              title="Edit"
              onPointerEnter={prepareEditor}
              onFocus={prepareEditor}
              onClick={() => startEditing(true)}
              className={TOOL_BUTTON}
            >
              <Pencil className="h-3.5 w-3.5" />
            </button>
          )}
        </>
      ),
    };
  }

  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    // The menus and Find & replace bar keep Escape for themselves, and dialogs handle their own
    if (
      event.key !== "Escape" ||
      (event.target as Element).closest("dialog") ||
      event.currentTarget.querySelector("[data-find-bar]")
    ) {
      return;
    }
    event.preventDefault(); // So that the panel around it stays open
    if (openingTokenRef.current !== null) {
      clearInputOpening(openingTokenRef.current);
      openingTokenRef.current = null;
    }
    onLeave?.();
    flushSync(() => setEditing(null));
    startRef.current?.focus();
  }

  function onBlur({ currentTarget, relatedTarget }: FocusEvent) {
    if (!currentTarget.contains(relatedTarget)) onLeave?.();
  }

  return {
    text: (
      // biome-ignore lint/a11y/noStaticElementInteractions: catches Escape and focus-out bubbling from the editor inside
      <div onKeyDown={onKeyDown} onBlur={onBlur}>
        <ErrorBoundary
          key={editor.itemId ?? editor.pageId ?? "text"}
          label="the editor"
          fallback={({ retry }) => (
            <RawMarkdownRecovery
              label={editor.label}
              value={value}
              compact
              title="This text can't be shown with its formatting"
              message="Something went wrong while opening the formatted editor. You can edit the Markdown below and save."
              onSave={async (nextMarkdown) => {
                onChange(nextMarkdown);
                await editor.onSave?.();
              }}
              onRetry={retry}
            />
          )}
        >
          <Suspense fallback={formatted}>
            <LazyPageEditor
              {...editor}
              compact
              placeholder={placeholder}
              autoFocus={editing.cursor}
              openingToken={editing.openingToken}
            />
          </Suspense>
        </ErrorBoundary>
      </div>
    ),
    tools: null,
  };
}

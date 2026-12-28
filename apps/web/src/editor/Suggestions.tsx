import type { Editor } from "@tiptap/core";
import { useEditorState } from "@tiptap/react";
import { CheckCircle2, Circle, FilePlus2, FileText, Hash, type LucideIcon } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { type LinkSuggestionConfig, useLinkSuggestions } from "../lib/useLinkSuggestions.ts";
import { BidiSentence } from "../ui/BidiText.tsx";
import type { Block } from "./blocks.ts";
import { findBlocks } from "./blocks.ts";
import { closeSuggestions, type Typed, typedText } from "./suggest.ts";

interface Option {
  key: string;
  label: string;
  hint?: string;
  done?: boolean;
  icon: LucideIcon;
  pick: () => void;
}

/** The list that opens under the cursor after "[[" and "/". */
export function Suggestions(props: {
  editor: Editor;
  blocks: readonly Block[];
  /** Only shown when someone looks for them */
  moreBlocks: readonly Block[];
  /** Without it, "[[" stays text */
  links: LinkSuggestionConfig | null;
}) {
  const { editor, links } = props;
  const typed = useEditorState({
    editor,
    selector: ({ editor }) => (editor.isFocused ? typedText(editor.state) : null),
  });
  if (!typed) return null;
  if (typed.kind === "page") {
    return links && <LinkSuggestions editor={editor} typed={typed} config={links} />;
  }
  return <BlockSuggestions {...props} typed={typed} />;
}

function BlockSuggestions(props: {
  editor: Editor;
  typed: Typed;
  blocks: readonly Block[];
  moreBlocks: readonly Block[];
}) {
  const { editor, typed } = props;
  const isInTable = editor.isActive("table");
  const blocks = typed.query
    ? findBlocks([...props.blocks, ...props.moreBlocks], typed.query)
    : props.blocks;
  const options = blocks
    .filter((block) => !isInTable || block.isInline)
    .map((block) => ({
      key: block.label,
      label: block.label,
      icon: block.icon,
      pick: () => {
        editor.chain().focus().deleteRange(typed).run();
        block.insert(editor);
      },
    }));
  return <OptionList editor={editor} typed={typed} label="Insert" options={options} />;
}

function LinkSuggestions(props: { editor: Editor; typed: Typed; config: LinkSuggestionConfig }) {
  const { editor, typed, config } = props;
  const { suggestions, empty } = useLinkSuggestions(typed.query, config);
  const showKinds = config.canLinkPages && config.canLinkItems;

  const linkPage = (target: string) =>
    editor
      .chain()
      .focus()
      .insertContentAt(typed, [
        { type: "pageLink", attrs: { target } },
        { type: "text", text: " " },
      ])
      .run();

  const linkItem = (id: string, title: string) =>
    editor
      .chain()
      .focus()
      .insertContentAt(typed, [
        { type: "itemMention", attrs: { id, label: title } },
        { type: "text", text: " " },
      ])
      .run();

  const options: Option[] = suggestions.map((suggestion) => {
    if (suggestion.kind === "new_page") {
      return {
        key: suggestion.key,
        label: `Link to a new page “${suggestion.title}”`,
        icon: FilePlus2,
        pick: () => linkPage(suggestion.title),
      };
    }
    if (suggestion.kind === "heading") {
      return {
        key: suggestion.key,
        label: suggestion.heading,
        hint: suggestion.pageTitle,
        icon: Hash,
        pick: () => linkPage(suggestion.target),
      };
    }
    if (suggestion.kind === "page") {
      return {
        key: suggestion.key,
        label: suggestion.title,
        hint:
          [suggestion.spaceName, showKinds ? "Page" : null].filter(Boolean).join(" · ") ||
          undefined,
        icon: FileText,
        pick: () => linkPage(suggestion.title),
      };
    }
    return {
      key: suggestion.key,
      label: suggestion.title,
      hint:
        [suggestion.spaceName, suggestion.done ? "Done" : null].filter(Boolean).join(" · ") ||
        undefined,
      done: suggestion.done,
      icon: suggestion.done ? CheckCircle2 : Circle,
      pick: () => linkItem(suggestion.id, suggestion.title),
    };
  });

  const ariaLabel = showKinds ? "Pages and items" : config.canLinkPages ? "Pages" : "Items";

  return (
    <OptionList editor={editor} typed={typed} label={ariaLabel} options={options} empty={empty} />
  );
}

/** Room between the list and the edges of the window */
const MARGIN = 8;

function OptionList(props: {
  editor: Editor;
  typed: Typed;
  label: string;
  options: readonly Option[];
  /** What to say when there is nothing to pick. Without it, there is no list then. */
  empty?: string;
}) {
  const { editor, typed, options } = props;
  const id = useId();
  const listRef = useRef<HTMLDivElement | null>(null);
  /** The picked option, for the text it was picked for */
  const [picked, setPicked] = useState({ query: typed.query, index: 0 });
  const index = picked.query === typed.query ? Math.min(picked.index, options.length - 1) : 0;
  const isOpen = options.length > 0 || Boolean(props.empty);
  const activeId = isOpen && options.length > 0 ? `${id}-${index}` : null;

  // The keyboard stays in the text, so the text says which option is picked
  useEffect(() => {
    const { dom } = editor.view;
    if (!activeId) return;
    dom.setAttribute("aria-controls", id);
    dom.setAttribute("aria-activedescendant", activeId);
    listRef.current?.querySelector(`[id="${activeId}"]`)?.scrollIntoView({ block: "nearest" });
    return () => {
      dom.removeAttribute("aria-controls");
      dom.removeAttribute("aria-activedescendant");
    };
  }, [editor, id, activeId]);

  useEffect(() => {
    const { suggest } = editor.storage;
    const move = (step: number) => {
      setPicked({ query: typed.query, index: (index + step + options.length) % options.length });
      return true;
    };
    suggest.onKeyDown = (event) => {
      if (!isOpen || event.isComposing) return false;
      if (event.key === "Escape") {
        editor.view.dispatch(closeSuggestions(editor.state.tr));
        // The panel or dialog around the editor stays open
        event.stopPropagation();
        return true;
      }
      if (options.length === 0 || event.metaKey || event.ctrlKey || event.altKey) return false;
      if (event.key === "ArrowDown") return move(1);
      if (event.key === "ArrowUp") return move(-1);
      if ((event.key !== "Enter" && event.key !== "Tab") || event.shiftKey) return false;
      options[index]?.pick();
      return true;
    };
    return () => {
      suggest.onKeyDown = null;
    };
  }, [editor, options, index, isOpen, typed.query]);

  // Under the text it belongs to, or above it when there is no room
  useLayoutEffect(() => {
    const list = listRef.current;
    const frame = list?.offsetParent?.getBoundingClientRect();
    if (!list || !frame) return;
    const text = editor.view.coordsAtPos(typed.from);
    const isAbove =
      text.bottom + list.offsetHeight + MARGIN > window.innerHeight &&
      text.top > window.innerHeight - text.bottom;
    const left = Math.min(text.left - frame.left, frame.width - list.offsetWidth);
    list.style.left = `${Math.max(0, left)}px`;
    list.style.top = isAbove ? "" : `${text.bottom - frame.top + 4}px`;
    list.style.bottom = isAbove ? `${frame.bottom - text.top + 4}px` : "";
  });

  if (!isOpen) return null;
  return (
    <div
      ref={listRef}
      id={id}
      role="listbox"
      aria-label={props.label}
      tabIndex={-1}
      // A click must not take the cursor out of the text
      onMouseDown={(event) => event.preventDefault()}
      className="absolute z-30 max-h-64 w-80 max-w-full overflow-y-auto rounded-lg border border-border-strong bg-surface-elevated p-1 text-xs shadow-xl"
    >
      {options.length === 0 && <p className="px-2 py-1.5 text-ink-muted">{props.empty}</p>}
      {options.map((option, each) => (
        // biome-ignore lint/a11y/useKeyWithClickEvents: the arrow keys and Enter work from the text
        <div
          key={option.key}
          id={`${id}-${each}`}
          role="option"
          aria-selected={each === index}
          tabIndex={-1}
          onClick={option.pick}
          // Not onMouseEnter: the list can open under a mouse that lies still
          onMouseMove={() => {
            if (each !== index) setPicked({ query: typed.query, index: each });
          }}
          className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-ink-primary aria-selected:bg-surface-hover forced-colors:aria-selected:bg-[Highlight] forced-colors:aria-selected:text-[HighlightText] forced-colors:aria-selected:[&_span]:text-[HighlightText] forced-colors:aria-selected:[&_svg]:text-[HighlightText]"
        >
          <option.icon className="h-3.5 w-3.5 shrink-0 text-ink-secondary" />
          <span
            className={`b4-bidi min-w-0 flex-1 truncate ${
              option.done ? "text-ink-secondary line-through" : ""
            }`}
          >
            <BidiSentence text={option.label} />
          </span>
          {option.hint && (
            <span className="b4-bidi shrink-0 text-2xs text-ink-muted">{option.hint}</span>
          )}
        </div>
      ))}
    </div>
  );
}

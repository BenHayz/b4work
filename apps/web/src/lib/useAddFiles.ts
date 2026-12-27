import { fileMarkdown } from "@b4work/contracts/files";
import {
  type ClipboardEvent,
  type DragEvent,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { addFiles, addingLabel, chooseFiles, filesFrom, hasFiles } from "./files.ts";
import { replaceInBox } from "./markdownEditing.ts";
import { pushToast } from "./toast.tsx";

export interface AddedToText {
  /** Says what is on its way. Until it is empty, the text is not ready to be sent. */
  status: string;
  /** Lets people pick files on their computer. */
  choose: () => void;
  onPaste: (event: ClipboardEvent) => void;
  /** For the text box, or for something around it. */
  dropZone: {
    "data-drop": true | undefined;
    onDragEnter: (event: DragEvent) => void;
    onDragOver: (event: DragEvent) => void;
    onDragLeave: (event: DragEvent) => void;
    onDrop: (event: DragEvent) => void;
  };
}

/**
 * Takes files into a text with Markdown. They can be pasted, dropped, or picked. In a text box they
 * go where the cursor is, and to the end of a text without one.
 */
export function useAddFiles(options: {
  value: string;
  onChange: (value: string) => void;
  boxRef?: RefObject<HTMLTextAreaElement | null>;
  /** Explicit character cap when the textarea does not set HTML `maxLength`. */
  maxLength?: number;
}): AddedToText {
  const [adding, setAdding] = useState<readonly File[]>([]);
  const [isOver, setIsOver] = useState(false);
  const latestRef = useRef(options);
  useLayoutEffect(() => {
    latestRef.current = options;
  });
  const isOpenRef = useRef(false);
  useEffect(() => {
    isOpenRef.current = true;
    return () => {
      isOpenRef.current = false;
    };
  }, []);
  const box = () => latestRef.current.boxRef?.current ?? null;

  async function add(files: readonly File[]) {
    if (files.length === 0) return;
    const { value = "", selectionEnd = 0 } = box() ?? {};
    const cursor = box() && {
      before: value.slice(0, selectionEnd),
      after: value.slice(selectionEnd),
    };
    setAdding((others) => [...others, ...files]);
    const added = await addFiles(files);
    setAdding((all) => all.filter((file) => !files.includes(file)));
    if (added.length === 0) return;
    if (!isOpenRef.current) {
      pushToast({ tone: "error", message: "You left before the file was there. Add it again." });
      return;
    }
    const markdown = added.map(fileMarkdown).join("\n");
    if (cursor) insertAt(cursor, markdown);
    else insertAtEnd(markdown);
  }

  function insertAtEnd(markdown: string) {
    const { value, onChange } = latestRef.current;
    const text = value.trimEnd();
    onChange(text ? `${text}\n\n${markdown}` : markdown);
  }

  /** Puts it where the cursor was, although the text on one side of it can be different by now. */
  function insertAt(cursor: { before: string; after: string }, markdown: string) {
    const { value: text, onChange } = latestRef.current;
    const input = box();
    const limit =
      latestRef.current.maxLength ?? (input && input.maxLength >= 0 ? input.maxLength : undefined);
    if (limit !== undefined && text.length + markdown.length > limit) {
      pushToast({ tone: "error", message: "The text is too long for another file." });
      return;
    }
    const place = text.startsWith(cursor.before)
      ? cursor.before.length
      : text.endsWith(cursor.after)
        ? text.length - cursor.after.length
        : text.length;
    if (!input || input !== document.activeElement) {
      onChange(text.slice(0, place) + markdown + text.slice(place));
      return;
    }
    // The cursor stays between the same letters, or comes after the file
    const moved = (at: number) => (at < place ? at : at + markdown.length);
    const [from, to] = [moved(input.selectionStart), moved(input.selectionEnd)];
    replaceInBox(input, { from: place, to: place, insert: markdown });
    input.setSelectionRange(from, to);
  }

  return {
    status: adding.length > 0 ? addingLabel(adding) : "",
    choose: () => void chooseFiles().then(add),
    onPaste: (event) => {
      const files = filesFrom(event.clipboardData);
      if (files.length === 0) return;
      event.preventDefault();
      const input = box();
      if (input && input.selectionStart !== input.selectionEnd) {
        replaceInBox(input, { from: input.selectionStart, to: input.selectionEnd, insert: "" });
      }
      void add(files);
    },
    dropZone: {
      "data-drop": isOver || undefined,
      onDragEnter: (event) => {
        if (hasFiles(event.dataTransfer)) setIsOver(true);
      },
      onDragOver: (event) => {
        if (hasFiles(event.dataTransfer)) event.preventDefault();
      },
      onDragLeave: ({ currentTarget, relatedTarget }) => {
        const isInside = relatedTarget instanceof Node && currentTarget.contains(relatedTarget);
        if (!isInside) setIsOver(false);
      },
      onDrop: (event) => {
        setIsOver(false);
        if (!hasFiles(event.dataTransfer)) return;
        event.preventDefault();
        box()?.focus();
        void add(filesFrom(event.dataTransfer));
      },
    },
  };
}

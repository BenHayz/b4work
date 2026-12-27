import type { Editor } from "@tiptap/core";
import { type FormEvent, useId, useState } from "react";
import { completeAddress } from "../lib/addresses.ts";
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { Dialog } from "../ui/Dialog.tsx";
import { FIELD } from "../ui/fieldStyles.ts";
import { linkAtCursor, openLinkAtCursor, removeLink, savePageLink, saveWebLink } from "./links.ts";

/** Links the selected text, or changes the link at the cursor. */
export function LinkDialog({ editor, onClose }: { editor: Editor; onClose: () => void }) {
  const formId = useId();
  const [link] = useState(() => linkAtCursor(editor));
  const [target, setTarget] = useState(link?.target ?? "");
  const [words, setWords] = useState(link?.words ?? "");
  const [error, setError] = useState<string | null>(null);
  const isPage = link?.kind === "page";
  // Selected text says already what the link shows
  const hasWords = link !== null || editor.state.selection.empty;

  function save(event: FormEvent) {
    event.preventDefault();
    const isSaved = isPage
      ? savePageLink(editor, target.trim(), words.trim())
      : saveWebLink(editor, completeAddress(target), words.trim());
    if (isSaved) onClose();
    else if (isPage) setError("The title of a linked page cannot have [ ] | or # in it.");
    else setError("This is not an address that a link can open.");
  }

  return (
    <Dialog
      title={link ? "Edit link" : "Add a link"}
      onClose={onClose}
      actions={
        <>
          {link && (
            <>
              <button
                type="button"
                onClick={() => {
                  removeLink(editor);
                  onClose();
                }}
                className={SECONDARY_BUTTON}
              >
                Remove link
              </button>
              <button
                type="button"
                onClick={() => {
                  if (openLinkAtCursor(editor)) onClose();
                  else setError("This address only works on the site it came from.");
                }}
                className={SECONDARY_BUTTON}
              >
                Open
              </button>
            </>
          )}
          <button type="submit" form={formId} className={PRIMARY_BUTTON}>
            Save
          </button>
        </>
      }
    >
      <form id={formId} onSubmit={save} className="space-y-3">
        <label className="block space-y-1 text-xs">
          <span>{isPage ? "Page" : "Address"}</span>
          <input
            required
            dir={isPage ? "auto" : "ltr"}
            value={target}
            onChange={(event) => {
              setTarget(event.target.value);
              setError(null);
            }}
            placeholder={isPage ? "Title of the page" : "https://example.com"}
            className={FIELD}
          />
        </label>
        {hasWords && (
          <label className="block space-y-1 text-xs">
            <span>Text</span>
            <input
              dir="auto"
              value={words}
              onChange={(event) => setWords(event.target.value)}
              placeholder={isPage ? target : "The address, if you leave this empty"}
              className={FIELD}
            />
          </label>
        )}
        {error && (
          <p role="alert" className="text-xs text-danger">
            {error}
          </p>
        )}
      </form>
    </Dialog>
  );
}

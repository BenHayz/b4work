import { Paperclip } from "lucide-react";
import type { AddedToText } from "../lib/useAddFiles.ts";
import { TOOL_BUTTON } from "./buttonStyles.ts";

/** Picks files for a text, and says when some are on their way. */
export function AddFilesButton({ files }: { files: AddedToText }) {
  return (
    <>
      <button
        type="button"
        aria-label="Add files"
        title="Add files. You can also paste or drop them."
        // The cursor stays in the text, where the files go
        onMouseDown={(event) => event.preventDefault()}
        onClick={files.choose}
        className={TOOL_BUTTON}
      >
        <Paperclip className="h-3.5 w-3.5" />
      </button>
      <output className="min-w-0 truncate text-xs text-ink-secondary">{files.status}</output>
    </>
  );
}

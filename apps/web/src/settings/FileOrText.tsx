import { FileUp } from "lucide-react";
import { useRef, useState } from "react";
import { SECONDARY_BUTTON } from "../ui/buttonStyles.ts";

/** Text to import, from a file or pasted. */
export function FileOrText(props: {
  /** The kinds of files, as for `<input type="file">`. */
  accept: string;
  maxMegabytes: number;
  /** Optional per-file size cap (for example, up to 100 MB for B4Work JSON exports). */
  maxMegabytesForFile?: (file: File) => number;
  /** Optional check run after reading a file; returning a message stops the upload. */
  validateFileText?: (text: string, file: File) => string | null;
  /** An example of what can be pasted. */
  placeholder: string;
  text: string;
  onChange: (text: string) => void;
  /** Called with the chosen file's name, or "" when text is pasted or cleared. */
  onFileNameChange?: (fileName: string) => void;
}) {
  const fileInput = useRef<HTMLInputElement | null>(null);
  const [fileName, setFileName] = useState("");
  const [pasting, setPasting] = useState(false);
  const [problem, setProblem] = useState("");

  async function readFile(file: File) {
    const limit = props.maxMegabytesForFile ? props.maxMegabytesForFile(file) : props.maxMegabytes;
    if (file.size > limit * 1024 * 1024) {
      setProblem(`${file.name} is larger than ${limit} MB.`);
      return;
    }
    const text = await file.text();
    const textProblem = props.validateFileText?.(text, file) ?? null;
    if (textProblem) {
      setProblem(textProblem);
      return;
    }
    setProblem("");
    setFileName(file.name);
    setPasting(false);
    props.onFileNameChange?.(file.name);
    props.onChange(text);
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2 text-xs text-ink-secondary">
        <input
          ref={fileInput}
          type="file"
          accept={props.accept}
          tabIndex={-1}
          aria-hidden="true"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = ""; // So that the same file can be chosen again
            if (file) void readFile(file);
          }}
          className="sr-only"
        />
        <button
          type="button"
          onClick={() => fileInput.current?.click()}
          className={SECONDARY_BUTTON}
        >
          <FileUp className="h-3.5 w-3.5" />
          Choose a file…
        </button>
        <button
          type="button"
          aria-expanded={pasting}
          onClick={() => setPasting((open) => !open)}
          className={SECONDARY_BUTTON}
        >
          Paste text
        </button>
        {props.text && !pasting && <span className="truncate">{fileName}</span>}
      </div>
      {problem && (
        <p role="alert" className="text-xs text-danger">
          {problem}
        </p>
      )}
      {pasting && (
        <textarea
          aria-label="Text to import"
          rows={5}
          value={props.text}
          onChange={(e) => {
            if (fileName) {
              setFileName("");
              props.onFileNameChange?.("");
            }
            props.onChange(e.target.value);
          }}
          placeholder={props.placeholder}
          className="w-full resize-y rounded-md border border-border-subtle bg-surface-base p-2.5 font-mono text-xs text-ink-primary placeholder:text-ink-muted focus-visible:outline-hidden focus-visible:border-accent"
        />
      )}
    </div>
  );
}

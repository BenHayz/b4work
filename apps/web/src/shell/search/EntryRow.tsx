import { splitAtWords } from "@b4work/contracts/searchWords";
import { Bidi, hasRtlOrBidi } from "../../ui/BidiText.tsx";
import { Key } from "../../ui/Key.tsx";
import type { Entry } from "./entries.ts";

/** A line of the search window. The keyboard stays in the text field, which says what is picked. */
export function EntryRow(props: {
  entry: Entry;
  /** For the text field, so that a screen reader can tell what is picked. */
  id: string;
  isSelected: boolean;
  /** What someone looks for, to mark it. */
  words: readonly string[];
  /** The mouse moved over it. */
  onPoint: () => void;
}) {
  const { entry, isSelected, words } = props;
  const { name, detail, excerpt, alternative } = entry;
  const accessibleLabel = entry.parentName
    ? [
        `${name}, part of ${entry.parentName}`,
        excerpt ? [excerpt.from, excerpt.text].filter(Boolean).join(" ") : undefined,
        detail && entry.kind !== "add" ? detail : undefined,
      ]
        .filter(Boolean)
        .join(", ")
    : undefined;
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: Enter in the text field does the same
    <div
      id={props.id}
      role="option"
      tabIndex={-1}
      aria-selected={isSelected}
      aria-label={accessibleLabel}
      onMouseMove={isSelected ? undefined : props.onPoint}
      onClick={entry.run}
      className="group flex min-h-9 scroll-mt-9 cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-1.5 text-ink-secondary aria-selected:bg-surface-hover forced-colors:aria-selected:bg-[Highlight] forced-colors:aria-selected:text-[HighlightText] forced-colors:aria-selected:[&_*]:text-[HighlightText] pointer-coarse:min-h-11"
    >
      {entry.icon}
      <span className="min-w-0 flex-1">
        {entry.kind === "add" ? (
          <span className="flex gap-x-1 text-ink-primary max-sm:flex-col">
            <span className="truncate">
              Add “<Bidi className="b4-bidi">{name}</Bidi>”
            </span>{" "}
            <span className="b4-bidi shrink-0 truncate sm:max-w-1/2">{detail}</span>
          </span>
        ) : entry.parentName ? (
          <span
            className={`max-sm:line-clamp-2 sm:flex sm:items-baseline sm:gap-1.5 ${
              entry.isDone ? "text-ink-muted" : "text-ink-primary"
            }`}
          >
            <span className={`b4-bidi min-w-0 sm:truncate ${entry.isDone ? "line-through" : ""}`}>
              <Marked text={name} words={words} />
            </span>{" "}
            <span
              title={entry.parentName}
              className="shrink-0 text-xs text-ink-secondary sm:max-w-[45%] sm:truncate"
            >
              · <Bidi className="b4-bidi">{entry.parentName}</Bidi>
            </span>
          </span>
        ) : (
          <span
            className={`b4-bidi max-sm:line-clamp-2 sm:block sm:truncate ${
              entry.isDone ? "text-ink-muted line-through" : "text-ink-primary"
            }`}
          >
            <Marked text={name} words={words} />
          </span>
        )}
        {/* The spaces between these parts are for screen readers */}{" "}
        {excerpt && (
          <span className="mt-0.5 block truncate text-xs">
            {excerpt.from}{" "}
            {hasRtlOrBidi(excerpt.text) ? (
              <bdi className="b4-bidi">
                <Marked text={excerpt.text} words={words} />
              </bdi>
            ) : (
              <Marked text={excerpt.text} words={words} />
            )}
          </span>
        )}
        {entry.details && (
          <span className="mt-1 flex flex-wrap gap-1.5 empty:hidden">{entry.details}</span>
        )}
      </span>{" "}
      <span className="flex shrink-0 items-center gap-1.5 empty:hidden max-sm:hidden">
        {entry.badges}
      </span>
      {detail && entry.kind !== "add" && (
        <span className="b4-bidi max-w-32 shrink-0 truncate text-xs">{detail}</span>
      )}
      {alternative && isSelected && (
        <span
          aria-hidden="true"
          onClick={(event) => {
            event.stopPropagation();
            alternative.run();
          }}
          className="shrink-0 rounded border border-border-strong bg-surface-card px-2 py-0.5 text-xs text-ink-primary hover:border-accent forced-colors:border-[HighlightText] forced-colors:bg-transparent forced-colors:text-[HighlightText] pointer-coarse:hidden"
        >
          {alternative.name}
        </span>
      )}
      {entry.keys && <KeyList keys={entry.keys} />}
    </div>
  );
}

function KeyList({ keys }: { keys: readonly string[] }) {
  const seen = new Map<string, number>();
  return (
    <span className="flex shrink-0 gap-1 pointer-coarse:hidden">
      {keys.map((key) => {
        const count = seen.get(key) ?? 0;
        seen.set(key, count + 1);
        return <Key key={count === 0 ? key : `${key}:${count}`}>{key}</Key>;
      })}
    </span>
  );
}

function Marked({ text, words }: { text: string; words: readonly string[] }) {
  if (words.length === 0) return text;
  let end = 0;
  return splitAtWords(text, words).map((part) => {
    end += part.text.length;
    if (!part.isFound) return part.text;
    return (
      <mark
        key={end}
        className="rounded-xs bg-accent/25 text-ink-primary forced-colors:bg-[Mark] forced-colors:text-[MarkText]"
      >
        {part.text}
      </mark>
    );
  });
}

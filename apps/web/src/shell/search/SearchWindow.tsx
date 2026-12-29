import type { BootstrapPayload } from "@b4work/contracts";
import {
  shortAddress,
  stripTrackingParams,
  validateItemLinkUrl,
} from "@b4work/contracts/itemLinks";
import { searchWords } from "@b4work/contracts/searchWords";
import { capitalize, countOf } from "@b4work/contracts/words";
import { useNavigate } from "@tanstack/react-router";
import { ChevronDown, Link2, Plus, Search, X } from "lucide-react";
import { type KeyboardEvent, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { explainError } from "../../lib/api.ts";
import { isModuleOnAnywhere } from "../../lib/modules.ts";
import type { Place } from "../../lib/places.ts";
import { isApplePlatform, shortcutLabel } from "../../lib/platform.ts";
import { consumeBufferedInput } from "../../lib/shortcutState.ts";
import { hasMod, resolveShortcutKey } from "../../lib/shortcuts.ts";
import { useSafeUndo } from "../../lib/useItemMutations.ts";
import { Bidi } from "../../ui/BidiText.tsx";
import { Key } from "../../ui/Key.tsx";
import { LengthNotice } from "../../ui/LengthNotice.tsx";
import { LoadError } from "../../ui/LoadError.tsx";
import { useModal } from "../../ui/useModal.ts";
import { AddingHelp } from "./AddingHelp.tsx";
import { EntryRow } from "./EntryRow.tsx";
import { type Entry, type EntryGroup, pickByName, pickByWords, withoutRepeats } from "./entries.ts";
import { listPlaceEntries } from "./listPlaceEntries.tsx";
import { SearchFilters } from "./SearchFilters.tsx";
import { type AppCommands, useActionEntries } from "./useActionEntries.tsx";
import { type AddedItemNotice, useAddEntries } from "./useAddEntries.tsx";
import { hasFilters, NO_FILTERS, useFound, useReadSearch } from "./useFound.ts";
import { useHere } from "./useHere.ts";
import { useThingEntries } from "./useThingEntries.tsx";

export type SearchMode = "search" | "add";

/** How a dialog looks that is all there is in its window. */
export const WHOLE_WINDOW =
  "m-0 flex h-dvh max-h-none w-screen max-w-none flex-col overflow-hidden bg-surface-elevated text-ink-primary";
const ON_TOP =
  "mx-auto mt-4 w-[calc(100vw-2rem)] max-w-xl overflow-hidden rounded-2xl border border-border-strong bg-surface-elevated text-ink-primary shadow-[0_24px_64px_-16px_rgba(0,0,0,0.65)] backdrop:bg-black/65 backdrop:backdrop-blur-[2px] sm:mt-[12vh]";

const FEW = 12;
/** The most that the server gives at once. */
const MANY = 50;
const MAX_SEARCH_LENGTH = 200;
const MAX_TITLE_LENGTH = 240;

const ENTER_DOES: Record<Entry["kind"], string> = {
  place: "Go there",
  action: "Do it",
  thing: "Open it",
  add: "Add it",
  more: "Show them",
};

/** Finds items and pages, goes to places, does things, and adds what isn't there yet. */
export function SearchWindow(props: {
  mode: SearchMode;
  /** What the text field starts with. */
  text?: string;
  /** Optional external URL attached via `/?capture=…&url=…` or `b4work://add?url=…`. */
  initialUrl?: string;
  /** Optional notes/selected text attached via `/?capture=…&notes=…` or `b4work://add?notes=…`. */
  initialNotes?: string;
  /** Token from `markInputOpening` so letters typed while opening land in the field. */
  openingToken?: number;
  /** In the small window of the desktop app, where there is no page behind it. */
  isWholeWindow?: boolean;
  bootstrap: BootstrapPayload;
  commands: AppCommands;
  onOpenItem: (itemId: string, find?: string) => void;
  onClose: () => void;
}) {
  const { bootstrap, commands, onOpenItem, onClose } = props;
  const { ref, onClose: onDialogClose } = useModal(onClose);
  const navigate = useNavigate();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const listId = useId();
  const [isAdding, setIsAdding] = useState(props.mode === "add");
  const [text, setText] = useState(props.text ?? "");
  const [attachedUrl, setAttachedUrl] = useState<string | undefined>(() => {
    if (!props.initialUrl) return undefined;
    const checked = validateItemLinkUrl(stripTrackingParams(props.initialUrl));
    return checked.ok ? checked.url : undefined;
  });
  const [notes, setNotes] = useState(props.initialNotes ?? "");
  const [showNotesBox, setShowNotesBox] = useState(() => Boolean(props.initialNotes?.trim()));
  const [lastAdded, setLastAdded] = useState<AddedItemNotice | null>(null);
  const safeUndo = useSafeUndo();
  const pendingCursorRef = useRef<number | null>(null);
  // Pre-filled link captures (/?capture=...&url=...&notes=...) and the floating /add window confirm one item and close.
  const stayOpenOnAdd =
    isAdding &&
    !props.isWholeWindow &&
    !props.text?.trim() &&
    !props.initialUrl &&
    !props.initialNotes?.trim();

  useLayoutEffect(() => {
    if (props.openingToken === undefined) return;
    const typedAhead = consumeBufferedInput(props.openingToken);
    if (typedAhead) {
      setText((current) => {
        const next = current + typedAhead;
        pendingCursorRef.current = next.length;
        return next;
      });
    }
    inputRef.current?.focus();
  }, [props.openingToken]);

  useLayoutEffect(() => {
    const at = pendingCursorRef.current;
    if (at === null || text.length < at) return;
    pendingCursorRef.current = null;
    const input = inputRef.current;
    if (input) {
      input.setSelectionRange(at, at);
      input.focus();
    }
  }, [text]);
  const [filters, setFilters] = useState(NO_FILTERS);
  const typed = text.trim();
  /** Otherwise the window shows what people often want. */
  const isAsking = typed !== "" || hasFilters(filters);
  /** Everything below belongs to one question, and is forgotten with the next one. */
  const question = JSON.stringify([isAdding, typed, filters]);
  const [pick, setPick] = useState<{ question: string; id: string } | null>(null);
  const [longList, setLongList] = useState<string | null>(null);
  const [enterFor, setEnterFor] = useState<string | null>(null);

  const here = useHere(bootstrap);
  const goTo = ({ path, search }: Pick<Place, "path" | "search">) => {
    onClose();
    void navigate({ to: path, search });
  };
  const places = listPlaceEntries(bootstrap, goTo);
  const actions = useActionEntries({
    bootstrap,
    commands,
    space: here.space,
    onOpenItem,
    close: onClose,
    onAddItem: () => {
      setIsAdding(true);
      setLastAdded(null);
      setText("");
    },
  });
  const things = useThingEntries({ bootstrap, here, goTo, onOpenItem, close: onClose });
  const adding = useAddEntries({
    bootstrap,
    here,
    rawText: text,
    typed,
    attachedUrl: isAdding ? attachedUrl : undefined,
    notes: isAdding ? notes : undefined,
    stayOpen: stayOpenOnAdd,
    onAdded: (added, { close }) => {
      if (close) {
        onClose();
        return;
      }
      setLastAdded(added);
      setText((current) => {
        if (current === added.submittedText) return "";
        if (current.startsWith(added.submittedText)) {
          return current.slice(added.submittedText.length).replace(/^\s+/, "");
        }
        return current;
      });
      if (listRef.current) listRef.current.scrollTop = 0;
      inputRef.current?.focus();
    },
    onOpenItem,
  });

  const readSearch = useReadSearch(bootstrap);
  const { chips, textQuery, ...filtersInText } = readSearch(isAdding ? "" : typed);
  const hasPages = isModuleOnAnywhere(bootstrap, "pages");
  const hasHabits = isModuleOnAnywhere(bootstrap, "habits");
  const type = filters.type === "all" ? filtersInText.entityType : filters.type;
  const kinds =
    type === "item"
      ? ["items"]
      : type === "page"
        ? ["pages"]
        : type === "habit"
          ? ["habits"]
          : ["items", ...(hasPages ? ["pages"] : []), ...(hasHabits ? ["habits"] : [])];
  const joinKinds = (list: readonly string[], word: "and" | "or") =>
    list.length <= 1 ? (list[0] ?? "") : `${list.slice(0, -1).join(", ")} ${word} ${list.at(-1)}`;
  const found = useFound({
    bootstrap,
    typed: isAdding ? adding.title : typed,
    filters: isAdding ? { ...NO_FILTERS, type: "item", isOpenOnly: true } : filters,
    spaceId: here.space?.id,
    limit: isAdding ? 5 : longList === question ? MANY : FEW,
  });
  const results = found.results?.map((result) =>
    things.toEntry(result, isAdding ? undefined : textQuery),
  );
  const words = searchWords(isAdding ? adding.title : textQuery);
  const limitLength = isAdding ? adding.title.length : textQuery.length;
  const limitMax = isAdding ? MAX_TITLE_LENGTH : MAX_SEARCH_LENGTH;
  const isInputTooLong = limitLength > limitMax;

  function listGroups(): EntryGroup[] {
    if (isAdding) {
      if (!typed && !attachedUrl) return [];
      return [
        {
          id: "add",
          heading: { text: "Add", isHidden: true },
          entries: isInputTooLong ? [] : adding.entries,
        },
        { id: "found", heading: { text: "Already there" }, entries: results ?? [] },
      ];
    }
    if (!isAsking) {
      if (!things.isReady) return [];
      return [
        {
          id: "recent",
          heading: { text: "Recent" },
          entries: withoutRepeats(things.recent, things.pinned).slice(0, 5),
        },
        { id: "pinned", heading: { text: "Pinned" }, entries: things.pinned.slice(0, 5) },
        { id: "actions", heading: { text: "Actions" }, entries: actions.main },
        { id: "places", heading: { text: "Go to" }, entries: places.main },
      ];
    }

    const isFiltered = hasFilters(filters) || chips.length > 0;
    // "#bug" and "p1" can also be meant for something new, but not "is:open"
    const canAdd = !hasFilters(filters) && !chips.some(({ rawToken }) => rawToken.includes(":"));
    const elsewhere = [...places.main, ...places.others, ...actions.main, ...actions.others];
    const names = isFiltered
      ? []
      : pickByName(withoutRepeats([...things.pinned, ...things.recent, ...elsewhere]), typed);
    const byName = {
      id: "names",
      heading: { text: "Best matches", isHidden: true },
      entries: names,
    };
    const heading = { text: capitalize(joinKinds(kinds, "and")) };
    if (!results && !found.error) {
      return [byName];
    }
    const more: Entry = {
      id: "more",
      kind: "more",
      name: "Show more",
      icon: <ChevronDown className="h-4 w-4 shrink-0" />,
      run: () => {
        setLongList(question);
        // The new ones come right after the last one
        const last = results?.at(-1);
        if (last) setPick({ question, id: last.id });
      },
    };
    return [
      byName,
      {
        id: "found",
        heading,
        entries: [
          ...withoutRepeats(results ?? [], names),
          ...(results?.length === FEW && longList !== question ? [more] : []),
        ],
      },
      {
        id: "others",
        heading: { text: "Places and actions" },
        entries: isFiltered ? [] : withoutRepeats(pickByWords(elsewhere, typed), names),
      },
      {
        id: "add",
        heading: { text: "Something new" },
        entries: canAdd && adding.title.length <= MAX_TITLE_LENGTH ? adding.entries : [],
      },
    ];
  }

  const groups = listGroups().filter(({ entries }) => entries.length > 0);
  const entries = groups.flatMap((group) => group.entries);
  const picked = pick?.question === question && entries.find(({ id }) => id === pick.id);
  const selected = picked || entries[0];
  const domId = ({ id }: Entry) => `${listId}-${id}`;
  const hasNameMatches = groups.some(({ id }) => id === "names");
  const searchStatusNotice =
    !isAdding && isAsking ? (
      !results && !found.error ? (
        <Note isLate>Searching…</Note>
      ) : isInputTooLong ? null : found.error ? (
        <div className="mb-2">
          <LoadError message="The search doesn't work right now." onRetry={found.retry} />
        </div>
      ) : results?.length === 0 && !hasNameMatches ? (
        <Note>
          {textQuery
            ? `No ${joinKinds(kinds, "or")} with these words.`
            : `There are no ${joinKinds(kinds, "or")} like that.`}
        </Note>
      ) : null
    ) : null;
  const searchOverflowNotice =
    !isAdding && isAsking && !isInputTooLong && results?.length === MANY ? (
      <Note>These are the first {MANY}. Another word would narrow it down.</Note>
    ) : null;

  function change(next: string): void {
    setText(next);
    if (listRef.current) listRef.current.scrollTop = 0;
  }

  /** What someone typed can be wrong for what still shows, so Enter opens what comes for it. */
  const isTooEarly =
    !isAdding && isAsking && !picked && found.isSearching && groups[0]?.id !== "names";
  const firstResult = groups.find(({ id }) => id === "found")?.entries[0];
  useEffect(() => {
    if (enterFor !== question || isTooEarly) return;
    setEnterFor(null);
    firstResult?.run();
  });

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      ref.current?.close();
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      if (event.repeat) return; // From the key that opened this window
      if (isTooEarly) setEnterFor(question);
      else if (hasMod(event)) selected?.alternative?.run();
      else selected?.run();
      return;
    }
    const isEmacsKey = isApplePlatform() && event.ctrlKey && !event.metaKey && !event.altKey;
    const resolvedKey = isEmacsKey ? resolveShortcutKey(event) : undefined;
    const isDown = event.key === "ArrowDown" || (isEmacsKey && resolvedKey === "n");
    const isUp = event.key === "ArrowUp" || (isEmacsKey && resolvedKey === "p");
    if (!isDown && !isUp) return;
    event.preventDefault();
    const next =
      selected && entries.at((entries.indexOf(selected) + (isDown ? 1 : -1)) % entries.length);
    if (!next) return;
    setPick({ question, id: next.id });
    document.getElementById(domId(next))?.scrollIntoView({ block: "nearest" });
  }

  const startedOutside = useRef(false);
  const label = isAdding ? "Add an item" : "Search";
  const ModeIcon = isAdding ? Plus : Search;
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape closes it, too
    <dialog
      ref={ref}
      aria-label={label}
      onClose={onDialogClose}
      onPointerDown={(event) => {
        startedOutside.current = event.target === event.currentTarget;
      }}
      onClick={(event) => {
        // Only a click beside the window hits the dialog itself
        if (startedOutside.current && event.target === event.currentTarget) onClose();
      }}
      className={props.isWholeWindow ? WHOLE_WINDOW : ON_TOP}
    >
      {stayOpenOnAdd && lastAdded && (
        <div
          role="status"
          aria-live="polite"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle bg-surface-card/70 px-3.5 py-2 text-xs text-ink-secondary"
        >
          <span className="min-w-0 flex-1 text-ink-primary">
            Added “<Bidi>{lastAdded.title}</Bidi>” {lastAdded.place}
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                onClose();
                onOpenItem(lastAdded.itemId);
              }}
              className="rounded px-1.5 py-0.5 font-medium text-accent focus-visible:outline-hidden hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-accent"
            >
              Open
            </button>
            <button
              type="button"
              onClick={() => {
                const batchId = lastAdded.batchId;
                setLastAdded(null);
                safeUndo.undoBatch(batchId);
                inputRef.current?.focus();
              }}
              className="rounded px-1.5 py-0.5 font-medium text-ink-secondary focus-visible:outline-hidden hover:bg-surface-hover hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent"
            >
              Undo
            </button>
          </div>
        </div>
      )}
      <div className="flex items-center gap-2.5 border-b border-border-subtle pr-1.5 pl-3.5">
        <ModeIcon className="h-4 w-4 shrink-0 text-ink-secondary" />
        <input
          ref={inputRef}
          dir="auto"
          role="combobox"
          aria-label={label}
          aria-expanded={entries.length > 0}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={selected && domId(selected)}
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint={isAdding ? "done" : "go"}
          aria-invalid={isInputTooLong || undefined}
          value={text}
          onChange={(event) => change(event.target.value)}
          onKeyDown={onKeyDown}
          placeholder={isAdding ? "What is there to do?" : "Search or add something…"}
          className="min-w-0 flex-1 bg-transparent py-3 text-sm focus-visible:outline-hidden placeholder:text-ink-muted pointer-coarse:text-base"
        />
        <button
          type="button"
          aria-label="Close"
          onClick={onClose}
          className="shrink-0 rounded-md p-2 text-ink-secondary focus-visible:outline-hidden hover:bg-surface-hover hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Always as high, so that nothing jumps while someone types */}
      <div
        className={`flex flex-col ${props.isWholeWindow ? "min-h-0 flex-1" : "h-[min(31rem,56dvh)]"}`}
      >
        {!isAdding && isAsking && (
          <SearchFilters
            filters={filters}
            onChange={setFilters}
            chips={chips}
            onRemoveChip={({ rawToken, rawTokens = [rawToken] }) =>
              change(
                typed
                  .split(/\s+/)
                  .filter((word) => !rawTokens.includes(word))
                  .join(" "),
              )
            }
            spaceName={here.space?.name}
            hasPages={hasPages}
            hasHabits={hasHabits}
          />
        )}
        <LengthNotice
          length={limitLength}
          max={limitMax}
          label={isAdding ? "A title" : "A search"}
          className="border-b border-border-subtle px-3.5 py-2"
        />
        {isAdding && (attachedUrl || showNotesBox) && (
          <div className="space-y-2 border-b border-border-subtle bg-surface-card/50 px-3.5 py-2 text-xs">
            {attachedUrl && (
              <div className="flex items-center gap-1.5 text-ink-secondary">
                <Link2 className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
                <a
                  href={attachedUrl}
                  target="_blank"
                  rel="noreferrer"
                  title={attachedUrl}
                  className="b4-bidi min-w-0 flex-1 truncate text-link hover:underline"
                >
                  {shortAddress(attachedUrl)}
                </a>
                <button
                  type="button"
                  aria-label="Remove attached link"
                  onClick={() => {
                    setAttachedUrl(undefined);
                    inputRef.current?.focus();
                  }}
                  className="rounded p-0.5 text-ink-muted focus-visible:outline-hidden hover:bg-surface-hover hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            )}
            {showNotesBox && (
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-2 text-ink-secondary">
                  <label htmlFor={`${listId}-notes`}>Notes</label>
                  <button
                    type="button"
                    onClick={() => {
                      setNotes("");
                      setShowNotesBox(false);
                      inputRef.current?.focus();
                    }}
                    className="rounded px-1 text-ink-muted focus-visible:outline-hidden hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent"
                  >
                    Clear
                  </button>
                </div>
                <textarea
                  id={`${listId}-notes`}
                  dir="auto"
                  rows={2}
                  value={notes}
                  onChange={(event) => setNotes(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      event.preventDefault();
                      ref.current?.close();
                    } else if (event.key === "Enter" && hasMod(event)) {
                      event.preventDefault();
                      selected?.run();
                    }
                  }}
                  placeholder="Notes for this item…"
                  className="w-full resize-none rounded border border-border-subtle bg-surface-base px-2 py-1.5 text-xs text-ink-primary placeholder:text-ink-muted focus-visible:outline-hidden focus-visible:border-accent focus-visible:ring-2 focus-visible:ring-accent/40"
                />
              </div>
            )}
          </div>
        )}
        {adding.error && (
          <p role="alert" className="border-b border-border-subtle px-3.5 py-2 text-sm text-danger">
            That didn't work: {explainError(adding.error)}
          </p>
        )}

        {/* biome-ignore lint/a11y/noStaticElementInteractions: prevents clicks in the list scroll area from taking focus out of the search input */}
        <div
          ref={listRef}
          // The cursor stays in the text
          onMouseDown={(event) => event.preventDefault()}
          className="min-h-0 flex-1 overflow-y-auto p-2 text-sm"
        >
          {isAdding && !typed && !attachedUrl && (
            <AddingHelp bootstrap={bootstrap} place={adding.place} />
          )}
          {searchStatusNotice}
          <div
            id={listId}
            role="listbox"
            aria-label={label}
            tabIndex={-1}
            hidden={entries.length === 0}
            className="focus-visible:outline-hidden"
          >
            {groups.map(({ id, heading, entries }) => (
              // biome-ignore lint/a11y/useSemanticElements: a <fieldset> is for a form
              <div key={id} role="group" aria-label={heading.text} className="mb-2">
                {!heading.isHidden && (
                  <p aria-hidden="true" className="px-2.5 pt-1.5 pb-1 text-xs text-ink-muted">
                    {heading.text}
                  </p>
                )}
                {entries.map((entry) => (
                  <EntryRow
                    key={entry.id}
                    entry={entry}
                    id={domId(entry)}
                    isSelected={entry === selected}
                    words={words}
                    onPoint={() => setPick({ question, id: entry.id })}
                  />
                ))}
              </div>
            ))}
          </div>
          {searchOverflowNotice}
        </div>
        {(selected || stayOpenOnAdd) && (
          <div className="flex items-center gap-4 border-t border-border-subtle px-3.5 py-2 text-xs text-ink-secondary pointer-coarse:hidden">
            {selected && (
              <>
                <span>
                  <Key>↵</Key> {ENTER_DOES[selected.kind]}
                </span>
                {selected.alternative && (
                  <button
                    type="button"
                    onClick={selected.alternative.run}
                    className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-ink-secondary transition-colors focus-visible:outline-hidden hover:bg-surface-hover hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent"
                  >
                    <span aria-hidden="true">
                      <Key>{shortcutLabel("↵")}</Key>
                    </span>
                    {selected.alternative.name}
                  </button>
                )}
              </>
            )}
            {stayOpenOnAdd && (
              <span>
                <Key>Esc</Key> Close
              </span>
            )}
            {selected && (
              <span className="ml-auto max-sm:hidden">
                <Key>↑</Key> <Key>↓</Key> Choose
              </span>
            )}
          </div>
        )}
      </div>
      <p aria-live="polite" className="sr-only">
        {typed && !isAdding && results && !found.isSearching && countOf(results.length, "result")}
      </p>
    </dialog>
  );
}

function Note(props: { isLate?: boolean; children: React.ReactNode }) {
  return (
    <p className={`px-2.5 py-1.5 text-ink-secondary ${props.isLate ? "b4-appear-late" : ""}`}>
      {props.children}
    </p>
  );
}

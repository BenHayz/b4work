import { dayInWords, useTodayDateKey } from "../../lib/date.ts";
import { capturedFields } from "../../lib/quickCapture.ts";
import { CaptureDetails } from "../../ui/CaptureDetails.tsx";
import { LengthNotice } from "../../ui/LengthNotice.tsx";
import { useAddItem } from "../board/useAddItem.ts";
import type { CalendarContext } from "./context.ts";

const MAX_TITLE_LENGTH = 240;

/** One line to add an item on a day. It stays for the next one, until someone leaves it empty. */
export function AddOnDay(props: { dateKey: string; context: CalendarContext; small?: boolean }) {
  const { dateKey } = props;
  const { draft, setDraft, entry, filtering, read, shows } = props.context.adding;
  const { spaceById } = props.context.index;
  const todayKey = useTodayDateKey();
  const text = draft?.text ?? "";
  const typed = text.trim();
  const parsed = read(typed, entry?.space.id, dateKey);
  const titleLength = parsed.title.length;
  const isTooLong = titleLength > MAX_TITLE_LENGTH;
  const addItem = useAddItem(entry, {
    filtering,
    describeOtherPlace: ({ scheduledFor, spaceId }) => {
      if (scheduledFor && scheduledFor !== dateKey)
        return `for ${dayInWords(scheduledFor, todayKey)}`;
      return shows(spaceId) ? null : `to ${spaceById.get(spaceId ?? "")?.space.name}`;
    },
  });

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!typed) {
      setDraft(null);
      return;
    }
    if (isTooLong || addItem.isPending) return;
    setDraft({ dateKey, text: "" });
    const { spaceId } = parsed;
    addItem
      .mutateAsync({
        ...capturedFields(parsed),
        ...(spaceId ? { spaceId } : {}),
        scheduledFor: parsed.scheduledFor ?? dateKey,
      })
      // Gives the text back, unless there is something new already
      .catch(() => setDraft((now) => (now?.text ? now : { dateKey, text: typed })));
  }

  return (
    <form onSubmit={submit} className="space-y-1">
      <input
        // biome-ignore lint/a11y/noAutofocus: opened by a click to type in it
        autoFocus
        dir="auto"
        aria-label={`New item for ${dayInWords(dateKey, todayKey)}`}
        aria-invalid={isTooLong || undefined}
        value={text}
        enterKeyHint="done"
        onChange={(e) => setDraft({ dateKey, text: e.target.value })}
        onBlur={() => {
          if (!typed) setDraft((now) => (now?.dateKey === dateKey ? null : now));
        }}
        onKeyDown={(e) => {
          if (e.key !== "Escape") return;
          e.preventDefault();
          const day = e.currentTarget.closest("[data-date-key]");
          setDraft(null);
          day?.querySelector<HTMLElement>("[data-add]")?.focus();
        }}
        placeholder={props.small ? "New item" : "New item (try !high, ~30m or @morning)"}
        className={`w-full rounded border bg-surface-card text-ink-primary placeholder:text-ink-muted focus-visible:outline-hidden ${
          isTooLong ? "border-danger" : "border-accent"
        } ${props.small ? "px-1.5 py-1 text-xs" : "px-3 py-2 text-sm"}`}
      />
      <LengthNotice length={titleLength} max={MAX_TITLE_LENGTH} label="A title" />
      {(parsed.hasMetadata || parsed.warnings.length > 0) && (
        <div className="flex flex-wrap gap-1">
          <CaptureDetails parsed={parsed} />
        </div>
      )}
    </form>
  );
}

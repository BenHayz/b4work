import type { FocusSession, Item } from "@b4work/contracts";
import { readItemLinks } from "@b4work/contracts/itemLinks";
import { countOf } from "@b4work/contracts/words";
import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { api } from "../lib/api.ts";
import { useChime } from "../lib/chime.ts";
import { focusLabel, formatCountdownMmSs } from "../lib/focusFormat.ts";
import { describeWholeNumberError, parseWholeNumber } from "../lib/numbers.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import {
  MAX_FOCUS_MINUTES,
  useFocusCountdown,
  useFocusNote,
  useFocusTimer,
} from "../lib/useFocusTimer.ts";
import { PRIMARY_BUTTON, QUIET_BUTTON, SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { Dialog } from "../ui/Dialog.tsx";
import { FIELD } from "../ui/fieldStyles.ts";
import { LengthNotice } from "../ui/LengthNotice.tsx";
import { MarkdownPreview } from "../ui/MarkdownPreview.tsx";
import { SubtaskChecklist } from "../ui/SubtaskChecklist.tsx";
import { Switch } from "../ui/Switch.tsx";

const MAX_NOTE_LENGTH = 500;
const MINUTES_RANGE = { min: 1, max: MAX_FOCUS_MINUTES };

/** The running focus timer and what it is about, without the rest of the app. */
export function FocusWindow(props: {
  session: FocusSession;
  onOpenItem: (itemId: string) => void;
  onClose: () => void;
}) {
  const { session, onClose } = props;
  const { itemId, plannedMinutes } = session;
  const timer = useFocusTimer();
  const { elapsedSec, plannedSec, remainingSec, isDone } = useFocusCountdown(session);
  const [note, setNote] = useFocusNote(session.id);
  const noteLength = note.trim().length;
  const isNoteTooLong = noteLength > MAX_NOTE_LENGTH;
  const [minutes, setMinutes] = useState("");
  const [minutesError, setMinutesError] = useState<string | null>(null);
  const [hasSound, setHasSound] = useChime();
  const formId = useId();
  const minutesErrorId = useId();

  const { data } = useQuery({
    queryKey: queryKeys.item(itemId ?? ""),
    queryFn: () => api.getItem(itemId ?? ""),
    enabled: itemId !== null,
  });
  const item = data?.item;
  // What counts unless the user says something else
  const passedMinutes = Math.min(plannedMinutes, Math.max(1, Math.round(elapsedSec / 60)));

  async function stop(completedItem?: Item) {
    if (isNoteTooLong) return;
    let actualMinutes: number | undefined;
    if (minutes.trim() !== "") {
      const parsed = parseWholeNumber(minutes, MINUTES_RANGE);
      if (!parsed.ok) {
        setMinutesError(describeWholeNumberError(MINUTES_RANGE));
        return;
      }
      actualMinutes = parsed.value;
    }
    const input = {
      ...(actualMinutes !== undefined ? { actualMinutes } : {}),
      ...(note.trim() ? { note: note.trim() } : {}),
    };
    if (await timer.finish(session, input, completedItem)) onClose();
  }

  function openItem(id: string) {
    onClose();
    props.onOpenItem(id);
  }

  return (
    <Dialog
      title={focusLabel(session)}
      closeLabel="Keep going"
      hidesPage
      busy={timer.isBusy}
      onClose={onClose}
      actions={
        <>
          <button
            type="button"
            title="Stop the timer without counting the time"
            disabled={timer.isBusy}
            onClick={async () => {
              if (await timer.discard(session)) onClose();
            }}
            className={SECONDARY_BUTTON}
          >
            Discard
          </button>
          {item && !item.completedAt && (
            <button
              type="button"
              disabled={timer.isBusy || isNoteTooLong}
              onClick={() => void stop(item)}
              className={SECONDARY_BUTTON}
            >
              Save and complete item
            </button>
          )}
          <button
            type="submit"
            form={formId}
            disabled={timer.isBusy || isNoteTooLong}
            className={PRIMARY_BUTTON}
          >
            Stop and save
          </button>
        </>
      }
    >
      <div className="space-y-3 py-3 text-center">
        <p
          role="timer"
          className={`text-6xl leading-none font-semibold tabular-nums ${
            isDone ? "text-success" : "text-ink-primary"
          }`}
        >
          {formatCountdownMmSs(remainingSec)}
        </p>
        <div className="mx-auto h-1.5 max-w-xs overflow-hidden rounded-full bg-border-subtle">
          <div
            className={`h-full rounded-full ${isDone ? "bg-success" : "bg-accent"}`}
            style={{ width: `${100 - (100 * remainingSec) / plannedSec}%` }}
          />
        </div>
        <p className="text-xs">
          {isDone ? "Time is up" : `${countOf(plannedMinutes, "minute")} planned`}
        </p>
        <div className="flex justify-center gap-2">
          {[5, 15].map((more) => (
            <button
              key={more}
              type="button"
              disabled={timer.isBusy || plannedMinutes >= MAX_FOCUS_MINUTES}
              onClick={() => void timer.extend(session, more)}
              className={SECONDARY_BUTTON}
            >
              +{more} minutes
            </button>
          ))}
        </div>
      </div>

      {item && (
        <section
          aria-label="What it is about"
          className="max-h-[35dvh] space-y-3 overflow-y-auto rounded-md border border-border-subtle bg-surface-base p-3"
        >
          {item.description.trim() && (
            <MarkdownPreview
              markdown={item.description}
              onOpenItem={openItem}
              linkRemoteImages
              className="leading-relaxed text-ink-primary"
            />
          )}
          {Boolean(data?.subtasks.length) && (
            <SubtaskChecklist parentItem={item} onOpenItem={openItem} />
          )}
          {readItemLinks(item.meta).map(({ id, url, title }) => (
            <a
              key={id}
              href={url}
              target="_blank"
              rel="noopener noreferrer"
              className="b4-bidi block truncate text-xs text-link hover:underline"
            >
              {title ?? url}
            </a>
          ))}
          <button
            type="button"
            onClick={() => openItem(item.id)}
            className={`${QUIET_BUTTON} -ml-3`}
          >
            Open the item
          </button>
        </section>
      )}

      <form
        id={formId}
        onSubmit={(e) => {
          e.preventDefault();
          void stop();
        }}
        className="space-y-1 text-xs"
      >
        <div className="flex items-end gap-3">
          <label className="grid min-w-0 flex-1 gap-1">
            <span>What did you get done? (optional)</span>
            <input
              dir="auto"
              aria-invalid={isNoteTooLong || undefined}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              className={FIELD}
            />
          </label>
          <label className="grid w-20 shrink-0 gap-1">
            <span>Minutes</span>
            <input
              type="text"
              inputMode="numeric"
              aria-invalid={Boolean(minutesError) || undefined}
              aria-describedby={minutesError ? minutesErrorId : undefined}
              value={minutes}
              onChange={(e) => {
                setMinutes(e.target.value);
                setMinutesError(null);
              }}
              placeholder={String(passedMinutes)}
              className={`${FIELD} tabular-nums`}
            />
          </label>
        </div>
        <LengthNotice length={noteLength} max={MAX_NOTE_LENGTH} label="A note" />
        {minutesError && (
          <p id={minutesErrorId} role="alert" className="text-danger">
            {minutesError}
          </p>
        )}
      </form>
      {timer.error && (
        <p role="alert" className="text-xs text-danger">
          {timer.error.message}
        </p>
      )}

      <div className="flex items-center justify-between gap-3 text-xs">
        <span aria-hidden="true">Sound at the end</span>
        <Switch label="Sound at the end" checked={hasSound} onChange={setHasSound} />
      </div>
    </Dialog>
  );
}

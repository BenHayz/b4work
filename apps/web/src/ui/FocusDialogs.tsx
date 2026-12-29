import type { FocusSession, SpaceWithMeta, UpdateFocusSessionInput } from "@b4work/contracts";
import { useQuery } from "@tanstack/react-query";
import { X } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { api } from "../lib/api.ts";
import { useTodayDateKey } from "../lib/date.ts";
import { describeWholeNumberError, parseWholeNumber } from "../lib/numbers.ts";
import { activeSpaces } from "../lib/spaces.ts";
import { MAX_FOCUS_MINUTES, useFocusTimer } from "../lib/useFocusTimer.ts";
import { useSettled } from "../lib/useSettled.ts";
import { Bidi } from "./BidiText.tsx";
import { PRIMARY_BUTTON, QUIET_BUTTON } from "./buttonStyles.ts";
import { Dialog } from "./Dialog.tsx";
import { FIELD } from "./fieldStyles.ts";
import { LengthNotice } from "./LengthNotice.tsx";

const MAX_NOTE_LENGTH = 500;
const MINUTES_RANGE = { min: 1, max: MAX_FOCUS_MINUTES };

/** Starts the focus timer for as long as someone likes, or open-ended until stopped. */
export function StartFocusDialog(props: { onClose: () => void }) {
  const timer = useFocusTimer();
  const [openEnded, setOpenEnded] = useState(false);
  const [minutes, setMinutes] = useState("45");
  const [minutesError, setMinutesError] = useState<string | null>(null);
  const [label, setLabel] = useState("");
  const minutesErrorId = useId();
  return (
    <FocusDialog
      title="Focus for how long?"
      submitLabel="Start"
      timer={timer}
      onSubmit={() => {
        if (openEnded) {
          return timer.start({
            plannedMinutes: null,
            ...(label.trim() ? { label: label.trim() } : {}),
          });
        }
        const parsed = parseWholeNumber(minutes, MINUTES_RANGE);
        if (!parsed.ok) {
          setMinutesError(describeWholeNumberError(MINUTES_RANGE));
          return Promise.resolve(false);
        }
        return timer.start({
          plannedMinutes: parsed.value,
          ...(label.trim() ? { label: label.trim() } : {}),
        });
      }}
      onClose={props.onClose}
    >
      <div className="space-y-2">
        {!openEnded && (
          <div className="space-y-1">
            <MinutesField
              value={minutes}
              errorId={minutesError ? minutesErrorId : undefined}
              onChange={(next) => {
                setMinutes(next);
                setMinutesError(null);
              }}
            />
            {minutesError && (
              <p id={minutesErrorId} role="alert" className="text-danger">
                {minutesError}
              </p>
            )}
          </div>
        )}
        <label className="flex w-fit cursor-pointer items-center gap-2 text-ink-secondary">
          <input
            type="checkbox"
            checked={openEnded}
            onChange={(e) => {
              setOpenEnded(e.target.checked);
              setMinutesError(null);
            }}
            className="h-3.5 w-3.5 rounded border-border-strong accent-accent"
          />
          <span>Until I stop (no end time)</span>
        </label>
      </div>
      <TextField
        label="What do you want to focus on? (optional)"
        maxLength={200}
        value={label}
        onChange={setLabel}
      />
    </FocusDialog>
  );
}

/** Adds time that nobody started the timer for. */
export function AddFocusDialog(props: {
  spaces: readonly SpaceWithMeta[];
  /** The day that the time is meant to count for. */
  dateKey: string;
  onClose: () => void;
}) {
  const { spaces } = props;
  const todayKey = useTodayDateKey();
  const timer = useFocusTimer();
  const [initialDateKey] = useState(props.dateKey);
  const [label, setLabel] = useState("");
  const [dateKey, setDateKey] = useState(initialDateKey);
  const [minutes, setMinutes] = useState("25");
  const [minutesError, setMinutesError] = useState<string | null>(null);
  const [spaceId, setSpaceId] = useState("");
  const [note, setNote] = useState("");
  const minutesErrorId = useId();
  const isDirty =
    label !== "" || dateKey !== initialDateKey || minutes !== "25" || spaceId !== "" || note !== "";
  const noteLength = note.trim().length;
  const isNoteTooLong = noteLength > MAX_NOTE_LENGTH;
  return (
    <FocusDialog
      title="Add focus time"
      submitLabel="Add"
      dirty={isDirty}
      disabled={isNoteTooLong}
      timer={timer}
      onSubmit={() => {
        const parsed = parseWholeNumber(minutes, MINUTES_RANGE);
        if (!parsed.ok) {
          setMinutesError(describeWholeNumberError(MINUTES_RANGE));
          return Promise.resolve(false);
        }
        return timer.addByHand({
          dateKey,
          actualMinutes: parsed.value,
          spaceId: spaceId || null,
          ...(label.trim() ? { label: label.trim() } : {}),
          ...(note.trim() ? { note: note.trim() } : {}),
        });
      }}
      onClose={props.onClose}
    >
      <TextField
        label="What did you focus on? (optional)"
        maxLength={200}
        value={label}
        onChange={setLabel}
      />
      <div className="space-y-1">
        <div className="flex gap-3">
          <MinutesField
            value={minutes}
            errorId={minutesError ? minutesErrorId : undefined}
            onChange={(next) => {
              setMinutes(next);
              setMinutesError(null);
            }}
          />
          <label className="grid flex-1 gap-1">
            <span>Day</span>
            <input
              type="date"
              required
              max={todayKey}
              value={dateKey}
              onChange={(e) => setDateKey(e.target.value)}
              className={FIELD}
            />
          </label>
        </div>
        {minutesError && (
          <p id={minutesErrorId} role="alert" className="text-danger">
            {minutesError}
          </p>
        )}
      </div>
      {activeSpaces(spaces).length > 0 && (
        <label className="grid gap-1">
          <span>Space</span>
          <select value={spaceId} onChange={(e) => setSpaceId(e.target.value)} className={FIELD}>
            <option value="">No Space</option>
            {activeSpaces(spaces).map(({ space }) => (
              <option key={space.id} value={space.id}>
                {space.name}
              </option>
            ))}
          </select>
        </label>
      )}
      <label className="grid gap-1">
        <span>Note (optional)</span>
        <input
          dir="auto"
          aria-invalid={isNoteTooLong || undefined}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          className={FIELD}
        />
        <LengthNotice length={noteLength} max={MAX_NOTE_LENGTH} label="A note" />
      </label>
    </FocusDialog>
  );
}

/** Edits a completed focus session: its length, day, linked item, and note. */
export function EditFocusDialog(props: {
  session: FocusSession;
  spaces?: readonly SpaceWithMeta[];
  onClose: () => void;
}) {
  const { session, spaces = [] } = props;
  const todayKey = useTodayDateKey();
  const timer = useFocusTimer();
  const [minutes, setMinutes] = useState(String(session.actualMinutes));
  const [minutesError, setMinutesError] = useState<string | null>(null);
  const [dateKey, setDateKey] = useState(session.dateKey);
  const [itemId, setItemId] = useState<string | null>(session.itemId);
  const [itemTitle, setItemTitle] = useState<string | null>(session.itemId ? session.label : null);
  const [itemSearch, setItemSearch] = useState("");
  const [label, setLabel] = useState(session.label ?? "");
  const [spaceId, setSpaceId] = useState(session.spaceId ?? "");
  const [note, setNote] = useState(session.note ?? "");
  const minutesErrorId = useId();

  const settledSearch = useSettled(itemSearch.trim(), 150);
  const itemMatches = useQuery({
    queryKey: ["focus", "item-picker", settledSearch],
    queryFn: () =>
      api.listItems({ titleContains: settledSearch, includeCompleted: true, limit: 8 }),
    enabled: settledSearch.length > 0,
  });

  const noteLength = note.trim().length;
  const isNoteTooLong = noteLength > MAX_NOTE_LENGTH;
  const isDirty =
    minutes !== String(session.actualMinutes) ||
    dateKey !== session.dateKey ||
    itemId !== session.itemId ||
    (itemId === null &&
      (label.trim() !== (session.label ?? "") || spaceId !== (session.spaceId ?? ""))) ||
    note.trim() !== (session.note ?? "");

  return (
    <FocusDialog
      title="Edit focus session"
      submitLabel="Save"
      dirty={isDirty}
      disabled={isNoteTooLong}
      timer={timer}
      onSubmit={() => {
        const parsed = parseWholeNumber(minutes, MINUTES_RANGE);
        if (!parsed.ok) {
          setMinutesError(describeWholeNumberError(MINUTES_RANGE));
          return Promise.resolve(false);
        }
        const patch: UpdateFocusSessionInput = {};
        if (parsed.value !== session.actualMinutes) patch.actualMinutes = parsed.value;
        if (dateKey !== session.dateKey) patch.dateKey = dateKey;
        if (itemId !== session.itemId) patch.itemId = itemId;
        if (itemId === null) {
          const trimmedLabel = label.trim();
          if (trimmedLabel !== session.label) patch.label = trimmedLabel;
          const nextSpaceId = spaceId || null;
          if (nextSpaceId !== session.spaceId) patch.spaceId = nextSpaceId;
        }
        const trimmedNote = note.trim();
        if (trimmedNote !== session.note) patch.note = trimmedNote;
        if (Object.keys(patch).length === 0) return Promise.resolve(true);
        return timer.update(session, patch);
      }}
      onClose={props.onClose}
    >
      <div className="space-y-1">
        <div className="flex gap-3">
          <MinutesField
            value={minutes}
            errorId={minutesError ? minutesErrorId : undefined}
            onChange={(next) => {
              setMinutes(next);
              setMinutesError(null);
            }}
          />
          <label className="grid flex-1 gap-1">
            <span>Day</span>
            <input
              type="date"
              required
              max={todayKey}
              value={dateKey}
              onChange={(e) => setDateKey(e.target.value)}
              className={FIELD}
            />
          </label>
        </div>
        {minutesError && (
          <p id={minutesErrorId} role="alert" className="text-danger">
            {minutesError}
          </p>
        )}
      </div>

      <div className="space-y-1.5">
        <span className="block text-ink-secondary">Item (optional)</span>
        {itemId ? (
          <div className="flex items-center justify-between gap-2 rounded-md border border-border-subtle bg-surface-card px-2.5 py-1.5">
            <span className="b4-bidi min-w-0 truncate text-ink-primary">
              <Bidi>{itemTitle ?? itemId}</Bidi>
            </span>
            <button
              type="button"
              aria-label="Remove linked item"
              onClick={() => {
                setItemId(null);
                setItemTitle(null);
              }}
              className={`${QUIET_BUTTON} shrink-0 px-1.5 py-0.5`}
            >
              <X className="h-3 w-3" />
              Remove
            </button>
          </div>
        ) : (
          <div className="space-y-1">
            <input
              type="search"
              dir="auto"
              aria-label="Item"
              value={itemSearch}
              onChange={(e) => setItemSearch(e.target.value)}
              placeholder="Search items to link…"
              className={FIELD}
            />
            {settledSearch.length > 0 && itemMatches.data && (
              <ul className="max-h-36 divide-y divide-border-subtle overflow-y-auto rounded-md border border-border-subtle bg-surface-card">
                {itemMatches.data.items.length === 0 ? (
                  <li className="px-2.5 py-1.5 text-ink-muted">No matching items.</li>
                ) : (
                  itemMatches.data.items.map((item) => (
                    <li key={item.id}>
                      <button
                        type="button"
                        onClick={() => {
                          setItemId(item.id);
                          setItemTitle(item.title);
                          setItemSearch("");
                        }}
                        className="b4-bidi block w-full truncate px-2.5 py-1.5 text-left text-ink-primary hover:bg-surface-hover focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
                      >
                        {item.title}
                      </button>
                    </li>
                  ))
                )}
              </ul>
            )}
          </div>
        )}
      </div>

      {itemId === null && (
        <>
          <TextField label="Label (optional)" maxLength={200} value={label} onChange={setLabel} />
          {spaces.length > 0 && (
            <label className="grid gap-1">
              <span>Space</span>
              <select
                value={spaceId}
                onChange={(e) => setSpaceId(e.target.value)}
                className={FIELD}
              >
                <option value="">No Space</option>
                {spaces.map(({ space }) => (
                  <option key={space.id} value={space.id}>
                    {space.name}
                  </option>
                ))}
              </select>
            </label>
          )}
        </>
      )}

      <label className="grid gap-1">
        <span>Note (optional)</span>
        <input
          dir="auto"
          aria-invalid={isNoteTooLong || undefined}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          className={FIELD}
        />
        <LengthNotice length={noteLength} max={MAX_NOTE_LENGTH} label="A note" />
      </label>
    </FocusDialog>
  );
}

/** Stays open until it worked, and says why when it didn't. */
function FocusDialog(props: {
  title: string;
  submitLabel: string;
  dirty?: boolean;
  disabled?: boolean;
  timer: ReturnType<typeof useFocusTimer>;
  onSubmit: () => Promise<boolean>;
  onClose: () => void;
  children: ReactNode;
}) {
  const { timer, dirty, disabled, onClose } = props;
  const formId = useId();
  return (
    <Dialog
      title={props.title}
      busy={timer.isBusy}
      dirty={dirty}
      onClose={onClose}
      actions={
        <button
          type="submit"
          form={formId}
          disabled={timer.isBusy || disabled}
          className={PRIMARY_BUTTON}
        >
          {props.submitLabel}
        </button>
      }
    >
      <form
        id={formId}
        onSubmit={async (e) => {
          e.preventDefault();
          if (disabled) return;
          if (await props.onSubmit()) onClose();
        }}
        className="space-y-3 text-xs"
      >
        {props.children}
        {timer.error && (
          <p role="alert" className="text-danger">
            {timer.error.message}
          </p>
        )}
      </form>
    </Dialog>
  );
}

function MinutesField(props: {
  value: string;
  errorId?: string;
  onChange: (value: string) => void;
}) {
  return (
    <label className="grid w-24 gap-1">
      <span>Minutes</span>
      <input
        type="text"
        inputMode="numeric"
        aria-invalid={Boolean(props.errorId) || undefined}
        aria-describedby={props.errorId}
        value={props.value}
        onChange={(e) => props.onChange(e.target.value)}
        className={`${FIELD} tabular-nums`}
      />
    </label>
  );
}

function TextField(props: {
  label: string;
  maxLength: number;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <label className="grid gap-1">
      <span>{props.label}</span>
      <input
        dir="auto"
        maxLength={props.maxLength}
        value={props.value}
        onChange={(e) => props.onChange(e.target.value)}
        className={FIELD}
      />
    </label>
  );
}

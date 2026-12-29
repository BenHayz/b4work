import type { FocusSession, SpaceWithMeta } from "@b4work/contracts";
import { formatDuration } from "@b4work/contracts/date";
import { focusPausedMinutes } from "@b4work/contracts/focus";
import { Trash2 } from "lucide-react";
import { useState } from "react";
import { useFocusTimer } from "../lib/useFocusTimer.ts";
import { EditFocusDialog } from "./FocusDialogs.tsx";

/** Focus sessions that are over. Click the length to edit a session, or remove it. */
export function FocusSessions(props: {
  sessions: readonly FocusSession[];
  /** What tells them apart in this list: the day, or what someone focused on. */
  nameOf: (session: FocusSession) => string;
  /** More about them in a few words, such as the day. */
  detailOf?: (session: FocusSession) => string;
  /** Spaces offered when editing an unattached session. */
  spaces?: readonly SpaceWithMeta[];
  /** Opens the item that a session belongs to. */
  onOpenItem?: (itemId: string) => void;
}) {
  const { sessions, nameOf, detailOf, spaces, onOpenItem } = props;
  const timer = useFocusTimer();
  const [editing, setEditing] = useState<FocusSession | null>(null);
  return (
    <>
      <ul className="divide-y divide-border-subtle text-xs">
        {sessions.map((session) => {
          const { itemId, note } = session;
          const duration = formatDuration(session.actualMinutes);
          const breakMinutes = focusPausedMinutes(session.pausedMs ?? 0);
          const name = nameOf(session);
          return (
            <li key={session.id} className="flex items-start gap-3 px-3 py-1.5">
              <button
                type="button"
                aria-label={`Edit ${duration} of focus: ${name}`}
                title="Edit session"
                disabled={timer.isBusy}
                onClick={() => setEditing(session)}
                className="w-14 shrink-0 rounded py-1 text-left text-ink-secondary tabular-nums focus-visible:outline-hidden hover:bg-surface-hover hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50"
              >
                {duration}
              </button>
              <div className="min-w-0 flex-1 py-1">
                {itemId && onOpenItem ? (
                  <button
                    type="button"
                    onClick={() => onOpenItem(itemId)}
                    className="b4-bidi max-w-full rounded text-left break-words text-ink-primary focus-visible:outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-accent"
                  >
                    {name}
                  </button>
                ) : (
                  <span className="b4-bidi break-words text-ink-primary">{name}</span>
                )}
                {breakMinutes > 0 && (
                  <p className="text-ink-muted">with a break of {formatDuration(breakMinutes)}</p>
                )}
                {note && <p className="b4-bidi break-words text-ink-secondary">{note}</p>}
              </div>
              {detailOf && <span className="py-1 text-ink-muted">{detailOf(session)}</span>}
              <button
                type="button"
                aria-label={`Remove ${duration} of focus: ${name}`}
                title="Remove"
                disabled={timer.isBusy}
                onClick={() => timer.remove(session)}
                className="shrink-0 rounded p-1 text-ink-secondary focus-visible:outline-hidden hover:bg-surface-hover hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </li>
          );
        })}
      </ul>
      {editing && (
        <EditFocusDialog session={editing} spaces={spaces} onClose={() => setEditing(null)} />
      )}
    </>
  );
}

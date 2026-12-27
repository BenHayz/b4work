import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, Download, RefreshCw } from "lucide-react";
import { useRef, useState } from "react";
import { api, getApiBaseUrl } from "../../lib/api.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { Dialog } from "../../ui/Dialog.tsx";
import { QUIET_BUTTON, SECONDARY_BUTTON } from "../../ui/buttonStyles.ts";
import { FIELD } from "../../ui/fieldStyles.ts";

/** Gives out a link, with which calendar apps can show what is planned here. */
export function CalendarAppDialog(props: {
  /** What the calendar on screen shows, to offer the same. Null means what is in no Space. */
  place?: { spaceId: string | null; name: string; slug?: string };
  onClose: () => void;
}) {
  const { place } = props;
  const queryClient = useQueryClient();
  const linkRef = useRef<HTMLInputElement | null>(null);
  const [isOnlyPlace, setIsOnlyPlace] = useState(true);
  const [includeNotes, setIncludeNotes] = useState(false);
  const [includeCompleted, setIncludeCompleted] = useState(false);
  const [remindOverride, setRemindOverride] = useState<boolean | null>(null);
  const [isReplacing, setIsReplacing] = useState(false);
  /** What came of the last button. Messages of the page are hidden behind the dialog. */
  const [result, setResult] = useState("");
  const spaceId = isOnlyPlace ? place?.spaceId : undefined;

  const link = useQuery({
    queryKey: queryKeys.calendarFeedToken(),
    queryFn: () => api.getCalendarFeedToken(),
    staleTime: 0,
    gcTime: 0,
  });
  const reminderSettings = useQuery({
    queryKey: queryKeys.reminderSettings(),
    queryFn: () => api.getReminderSettings(),
  });
  const remindDeadlines = remindOverride ?? reminderSettings.data?.calendarFeedReminders ?? false;
  const showsOwnError = { showsOwnError: true };
  const saveReminders = useMutation({
    mutationFn: (calendarFeedReminders: boolean) =>
      api.updateReminderSettings({ calendarFeedReminders }),
    onSuccess: (saved) => {
      setRemindOverride(null);
      queryClient.setQueryData(queryKeys.reminderSettings(), saved);
      void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix });
    },
    onError: () => {
      setRemindOverride(null);
    },
    meta: showsOwnError,
  });
  const replaceLink = useMutation({
    mutationFn: () => api.rotateCalendarFeedToken(),
    onSuccess: (next) => {
      queryClient.setQueryData(queryKeys.calendarFeedToken(), next);
      setIsReplacing(false);
      setResult("This is a new link. The old one no longer works.");
    },
    meta: showsOwnError,
  });
  const download = useMutation({
    mutationFn: () =>
      api.downloadCalendarIcs({
        spaceId,
        summaryOnly: !includeNotes,
        includeCompleted,
        reminders: remindDeadlines,
      }),
    onSuccess: (icsText) => {
      const url = URL.createObjectURL(new Blob([icsText], { type: "text/calendar;charset=utf-8" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = spaceId && place?.slug ? `b4work-${place.slug}.ics` : "b4work.ics";
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setResult(`Downloaded ${a.download}`);
    },
    meta: showsOwnError,
  });
  const error = link.error ?? replaceLink.error ?? download.error ?? saveReminders.error;

  function linkUrl(): string {
    if (!link.data) return "";
    const params = new URLSearchParams({ token: link.data.token });
    if (spaceId !== undefined) params.set("spaceId", spaceId ?? "null");
    if (includeNotes) params.set("summaryOnly", "false");
    if (includeCompleted) params.set("includeCompleted", "true");
    if (remindDeadlines) params.set("reminders", "1");
    return `${getApiBaseUrl() || window.location.origin}${link.data.feedPath}?${params}`;
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(linkUrl());
      setResult("Copied the link.");
    } catch {
      // Browsers only allow it on a safe address, so not on a phone in the home network
      linkRef.current?.select();
      setResult(
        "This browser does not let B4Work copy. The link is selected, so copy it yourself.",
      );
    }
  }

  return (
    <Dialog title="Show in a calendar app" closeLabel="Close" onClose={props.onClose}>
      <p>
        Calendar apps on this computer, such as Apple Calendar, can follow this link. They only read
        what is planned. An online calendar can’t open it, so download the file for that.
      </p>
      <div className="space-y-2 text-xs text-ink-primary">
        {place && (
          <Option label={`Only ${place.name}`} checked={isOnlyPlace} onChange={setIsOnlyPlace} />
        )}
        <Option label="Include notes" checked={includeNotes} onChange={setIncludeNotes} />
        <Option
          label="Include completed items"
          checked={includeCompleted}
          onChange={setIncludeCompleted}
        />
        <Option
          label="Remind me of deadlines"
          checked={remindDeadlines}
          onChange={(next) => {
            setRemindOverride(next);
            saveReminders.mutate(next);
          }}
        />
      </div>
      <div className="flex items-center gap-2">
        <input
          ref={linkRef}
          type="text"
          readOnly
          aria-label="Calendar link"
          value={linkUrl()}
          onFocus={(e) => e.currentTarget.select()}
          className={`${FIELD} min-w-0 flex-1`}
        />
        <button
          type="button"
          disabled={!link.data}
          onClick={() => void copy()}
          className={SECONDARY_BUTTON}
        >
          <Copy className="h-3.5 w-3.5" />
          Copy
        </button>
      </div>
      {isReplacing ? (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="mr-auto text-ink-primary">
            Apps that follow the old link stop getting changes.
          </span>
          <button type="button" onClick={() => setIsReplacing(false)} className={QUIET_BUTTON}>
            Keep it
          </button>
          <button
            type="button"
            disabled={replaceLink.isPending}
            onClick={() => replaceLink.mutate()}
            className={SECONDARY_BUTTON}
          >
            Replace it
          </button>
        </div>
      ) : (
        <div className="-ml-3 flex flex-wrap">
          <button
            type="button"
            disabled={download.isPending}
            onClick={() => download.mutate()}
            className={QUIET_BUTTON}
          >
            <Download className="h-3.5 w-3.5" />
            Download as a file
          </button>
          <button
            type="button"
            disabled={!link.data}
            onClick={() => {
              setResult("");
              setIsReplacing(true);
            }}
            className={QUIET_BUTTON}
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Make a new link
          </button>
        </div>
      )}
      {error ? (
        <p role="alert" className="text-xs text-danger">
          {error.message}
        </p>
      ) : (
        <output className="block text-xs text-ink-primary empty:hidden">{result}</output>
      )}
    </Dialog>
  );
}

function Option(props: { label: string; checked: boolean; onChange: (next: boolean) => void }) {
  return (
    <label className="flex cursor-pointer items-center gap-2">
      <input
        type="checkbox"
        checked={props.checked}
        onChange={(e) => props.onChange(e.target.checked)}
        className="h-3.5 w-3.5 accent-accent"
      />
      {props.label}
    </label>
  );
}

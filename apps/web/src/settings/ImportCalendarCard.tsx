import type { SpaceWithMeta } from "@b4work/contracts";
import { countOf } from "@b4work/contracts/words";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { TriangleAlert, X } from "lucide-react";
import { useState } from "react";
import { api } from "../lib/api.ts";
import { useToast } from "../lib/toast.tsx";
import { useSafeUndo } from "../lib/useItemMutations.ts";
import { PRIMARY_BUTTON } from "../ui/buttonStyles.ts";
import { FileOrText } from "./FileOrText.tsx";
import { SettingsCard } from "./SettingsCard.tsx";
import { SpaceSelect } from "./selects.tsx";

function describeUnsupportedCalendarEvents(names: readonly string[]): string {
  const verb = names.length === 1 ? "repeats" : "repeat";
  return `Left out ${countOf(names.length, "event")} that ${verb} in a way B4Work can't read yet: ${names.join(", ")}`;
}

export function ImportCalendarCard(props: { spaces: SpaceWithMeta[] }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const safeUndo = useSafeUndo();
  const [icsText, setIcsText] = useState("");
  const [spaceId, setSpaceId] = useState("");
  const [lastUnsupported, setLastUnsupported] = useState<string[]>([]);

  const importEvents = useMutation({
    mutationFn: () => api.syncIcs({ icsText, spaceId: spaceId || null }),
    onSuccess: ({ result }) => {
      const { created, updated, skipped, totalProcessed, batchId } = result;
      const removed = result.removed ?? 0;
      const unsupported = result.unsupportedEvents ?? [];
      setIcsText("");
      setLastUnsupported(unsupported);
      void queryClient.invalidateQueries();
      const hasActivity = totalProcessed > 0 || removed > 0;
      const removedSuffix = removed > 0 ? `, ${removed} removed` : "";
      toast.push({
        tone: hasActivity ? "success" : "info",
        message: hasActivity
          ? `Calendar: ${created} new, ${updated} updated, ${skipped} unchanged${removedSuffix}`
          : unsupported.length > 0
            ? describeUnsupportedCalendarEvents(unsupported)
            : "There are no events in the next 30 days",
        actionLabel: batchId ? "Undo" : undefined,
        onAction: batchId ? () => safeUndo.undoBatch(batchId) : undefined,
      });
    },
  });

  return (
    <SettingsCard
      title="Import calendar events"
      description="Adds the events of the next 30 days, each on its own day, from the .ics file that Apple Calendar, Google Calendar and others can export. Importing it again later updates them and moves canceled events to the Trash."
    >
      <FileOrText
        accept=".ics,text/calendar"
        maxMegabytes={1}
        placeholder="BEGIN:VCALENDAR…"
        text={icsText}
        onChange={(next) => {
          setIcsText(next);
          if (next.trim()) setLastUnsupported([]);
        }}
      />
      {!icsText.trim() && lastUnsupported.length > 0 && (
        <div
          role="status"
          className="flex items-start justify-between gap-2 rounded-md border border-border-subtle bg-surface-base p-3 text-xs text-warning"
        >
          <p className="flex items-start gap-1.5">
            <TriangleAlert className="mt-px h-3.5 w-3.5 shrink-0" />
            <span>{describeUnsupportedCalendarEvents(lastUnsupported)}</span>
          </p>
          <button
            type="button"
            aria-label="Dismiss calendar notice"
            onClick={() => setLastUnsupported([])}
            className="rounded p-0.5 text-ink-secondary hover:text-ink-primary"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
      {icsText.trim() && (
        <>
          <SpaceSelect label="Add to" spaces={props.spaces} value={spaceId} onChange={setSpaceId} />
          <button
            type="button"
            disabled={importEvents.isPending}
            onClick={() => importEvents.mutate()}
            className={PRIMARY_BUTTON}
          >
            {importEvents.isPending ? "Importing…" : "Import events"}
          </button>
        </>
      )}
    </SettingsCard>
  );
}

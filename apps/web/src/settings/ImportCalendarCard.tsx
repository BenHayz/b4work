import type { SpaceWithMeta } from "@b4work/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../lib/api.ts";
import { useToast } from "../lib/toast.tsx";
import { useSafeUndo } from "../lib/useItemMutations.ts";
import { PRIMARY_BUTTON } from "../ui/buttonStyles.ts";
import { FileOrText } from "./FileOrText.tsx";
import { SettingsCard } from "./SettingsCard.tsx";
import { SpaceSelect } from "./selects.tsx";

export function ImportCalendarCard(props: { spaces: SpaceWithMeta[] }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const safeUndo = useSafeUndo();
  const [icsText, setIcsText] = useState("");
  const [spaceId, setSpaceId] = useState("");

  const importEvents = useMutation({
    mutationFn: () => api.syncIcs({ icsText, spaceId: spaceId || null }),
    onSuccess: ({ result }) => {
      const { created, updated, skipped, totalProcessed, batchId } = result;
      setIcsText("");
      void queryClient.invalidateQueries();
      toast.push({
        tone: totalProcessed > 0 ? "success" : "info",
        message:
          totalProcessed > 0
            ? `Calendar: ${created} new, ${updated} updated, ${skipped} unchanged`
            : "There are no events in the next 30 days",
        actionLabel: batchId ? "Undo" : undefined,
        onAction: batchId ? () => safeUndo.undoBatch(batchId) : undefined,
      });
    },
  });

  return (
    <SettingsCard
      title="Import calendar events"
      description="Adds the events of the next 30 days, each on its own day, from the .ics file that Apple Calendar, Google Calendar and others can export. Importing it again later updates them."
    >
      <FileOrText
        accept=".ics,text/calendar"
        maxMegabytes={1}
        placeholder="BEGIN:VCALENDAR…"
        text={icsText}
        onChange={setIcsText}
      />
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

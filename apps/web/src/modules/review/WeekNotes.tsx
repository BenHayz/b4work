import type { WeeklyReview } from "@b4work/contracts";
import type { ReviewedWeek } from "@b4work/contracts/weeklyReview";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useId } from "react";
import { api } from "../../lib/api.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { useStoredState } from "../../lib/useStoredState.ts";
import { AutoGrowTextarea } from "../../ui/AutoGrowTextarea.tsx";
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from "../../ui/buttonStyles.ts";
import { LengthNotice } from "../../ui/LengthNotice.tsx";
import { Section } from "../../ui/Section.tsx";

const MAX_WEEK_NOTES_LENGTH = 4000;

/** What someone thinks about the week. It goes on a page, together with what got done. */
export function WeekNotes(props: {
  week: ReviewedWeek;
  /** The Monday of the week. */
  from: string;
  /** Explicit Monday when reviewing an older week. */
  weekStart?: string;
  todayKey: string;
  page: WeeklyReview["page"];
}) {
  const { week, from, weekStart, todayKey, page } = props;
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const buttonNoteId = useId();
  // Stays until it is on the page, also when someone looks something up elsewhere first
  const [draft, setDraft] = useStoredState(`b4work-week-notes-${from}`, (stored) =>
    typeof stored === "string" ? stored : null,
  );
  const notes = draft?.trim();
  const notesLength = notes?.length ?? 0;
  const isTooLong = notesLength > MAX_WEEK_NOTES_LENGTH;
  const save = useMutation({
    mutationFn: () =>
      api.writeWeeklyPage({
        date: todayKey,
        week,
        ...(weekStart ? { weekStart } : {}),
        notes,
      }),
    onSuccess: ({ page: saved }) => {
      setDraft(null);
      void queryClient.invalidateQueries({ queryKey: queryKeys.pagesPrefix });
      void queryClient.invalidateQueries({ queryKey: queryKeys.weeklyReviewPrefix });
      void navigate({ to: "/pages", search: { page: saved.id } });
    },
  });
  return (
    <Section title="Notes">
      <form
        className="space-y-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (!save.isPending && !isTooLong) save.mutate();
        }}
      >
        <AutoGrowTextarea
          aria-label="Notes about the week"
          aria-describedby={buttonNoteId}
          aria-invalid={isTooLong || undefined}
          rows={4}
          value={draft ?? ""}
          onChange={(e) => setDraft(e.target.value || null)}
          placeholder="What went well? What matters next week?"
          className={`rounded-lg border bg-surface-elevated text-sm text-ink-primary *:p-3 after:p-3 placeholder:*:text-ink-muted ${
            isTooLong
              ? "border-danger focus-within:border-danger"
              : "border-border-subtle focus-within:border-accent"
          }`}
        />
        <LengthNotice length={notesLength} max={MAX_WEEK_NOTES_LENGTH} label="Notes" />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p id={buttonNoteId} className="min-w-0 flex-1 basis-48 text-xs text-ink-muted">
            {page
              ? "They go on the page about the week."
              : "They go on a page about the week, together with what got done."}
          </p>
          <button
            type="submit"
            disabled={save.isPending || isTooLong}
            className={notes ? PRIMARY_BUTTON : SECONDARY_BUTTON}
          >
            {save.isPending
              ? "Saving..."
              : notes
                ? "Save and open the page"
                : page
                  ? "Open the page"
                  : "Write the page"}
          </button>
        </div>
      </form>
    </Section>
  );
}

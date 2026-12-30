import { countOf } from "@b4work/contracts/words";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { GitPullRequest } from "lucide-react";
import { api } from "../../lib/api.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { LIST_CARD } from "../../ui/listStyles.ts";
import { Section } from "../../ui/Section.tsx";

/**
 * Quiet, read-only summary card on Today when the PR review queue is switched on.
 * Shows only live counts and a single jump into Views -> PR review queue (zero duplicated items).
 */
export function PrReviewSummaryCard(props: { enabled: boolean; todayKey: string }) {
  const { enabled, todayKey } = props;
  const query = useQuery({
    queryKey: queryKeys.prQueue(todayKey),
    queryFn: () => api.getPrQueue({ dateKey: todayKey }),
    enabled,
    staleTime: 120_000,
    retry: false,
  });

  if (!enabled) return null;
  const counts = query.data?.queue?.counts;
  if (!counts || counts.ready === 0) return null;

  const breakdown: string[] = [];
  if (counts.unblock > 0) breakdown.push(`${counts.unblock} unblock & urgent`);
  if (counts.quickWin > 0) {
    breakdown.push(`${counts.quickWin} quick ${counts.quickWin === 1 ? "win" : "wins"}`);
  }
  if (counts.deepReview > 0) breakdown.push(`${counts.deepReview} deeper review`);

  return (
    <Section title="Pull requests">
      <div className={LIST_CARD}>
        <Link
          to="/views"
          search={{ view: "pr_review" }}
          className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-2.5 text-sm transition-colors focus-visible:outline-hidden hover:bg-surface-hover/50 focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset"
        >
          <span className="flex min-w-0 items-center gap-2 font-medium text-ink-primary">
            <GitPullRequest aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-accent" />
            <span>{countOf(counts.ready, "pull request")} ready to review</span>
          </span>
          <span className="flex flex-wrap items-center gap-x-2 text-xs text-ink-secondary">
            {breakdown.length > 0 && <span>{breakdown.join(" · ")}</span>}
            {counts.needsWork > 0 && (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-ink-muted">{counts.needsWork} not ready</span>
              </>
            )}
          </span>
        </Link>
      </div>
    </Section>
  );
}

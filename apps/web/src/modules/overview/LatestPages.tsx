import type { LinkedPageSummary, Space } from "@b4work/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { Calendar, FileText, Plus } from "lucide-react";
import { useRef } from "react";
import { api } from "../../lib/api.ts";
import { shortMoment } from "../../lib/date.ts";
import { UNTITLED } from "../../lib/pages.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { QUIET_BUTTON } from "../../ui/buttonStyles.ts";
import { LIST_CARD } from "../../ui/listStyles.ts";
import { Section } from "../../ui/Section.tsx";

/** The pages of a Space that changed last. */
export function LatestPages(props: {
  space: Space;
  pages: readonly LinkedPageSummary[];
  total?: number;
}) {
  const { space, pages, total = pages.length } = props;
  const effectiveTotal = Math.max(pages.length, total);
  const isCut = effectiveTotal > pages.length;
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const pageAt = (page: { id: string }) => ({
    to: "/s/$slug",
    params: { slug: space.slug },
    search: { view: "pages", page: page.id },
  });
  const startingRef = useRef(false);
  const start = useMutation({
    mutationFn: () => api.createPage({ title: UNTITLED, contentMd: "", spaceId: space.id }),
    onSuccess: ({ page }) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.pagesPrefix });
      void queryClient.invalidateQueries({ queryKey: queryKeys.spaceOverviewPrefix });
      void navigate(pageAt(page));
    },
    onError: () => {
      startingRef.current = false;
    },
  });
  return (
    <Section
      title="Pages"
      count={isCut ? `${pages.length} of ${effectiveTotal}` : undefined}
      action={
        <button
          type="button"
          disabled={start.isPending}
          onClick={(event) => {
            if (event.detail > 1 || startingRef.current || start.isPending) return;
            startingRef.current = true;
            start.mutate();
          }}
          className={QUIET_BUTTON}
        >
          <Plus className="h-3.5 w-3.5" />
          New page
        </button>
      }
    >
      {pages.length > 0 ? (
        <ul className={LIST_CARD}>
          {pages.map((page) => {
            const Icon = page.kind === "daily_log" ? Calendar : FileText;
            return (
              <li key={page.id}>
                <Link
                  {...pageAt(page)}
                  className="flex items-center gap-2.5 px-4 py-2 -outline-offset-2 hover:bg-surface-hover/40"
                >
                  <Icon className="h-4 w-4 shrink-0 text-ink-secondary" />
                  <span className="b4-bidi min-w-0 flex-1 truncate text-sm text-ink-primary">
                    {page.title}
                  </span>
                  <span className="shrink-0 text-xs text-ink-muted">
                    {shortMoment(page.updatedAt)}
                  </span>
                </Link>
              </li>
            );
          })}
          {isCut && (
            <li className="flex items-center justify-between gap-2 px-4 py-2 text-xs">
              <span className="text-ink-muted">
                Showing {pages.length} of {effectiveTotal}
              </span>
              <Link
                to="/s/$slug"
                params={{ slug: space.slug }}
                search={{ view: "pages" }}
                className="text-link"
              >
                Show all {effectiveTotal}
              </Link>
            </li>
          )}
        </ul>
      ) : (
        <p className="text-sm text-ink-secondary">No pages yet.</p>
      )}
    </Section>
  );
}

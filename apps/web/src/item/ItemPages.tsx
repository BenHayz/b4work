import type { LinkedPageSummary, SpaceWithMeta } from "@b4work/contracts";
import { FileText, Plus } from "lucide-react";
import type { ReactNode } from "react";
import { Bidi } from "../ui/BidiText.tsx";
import { TOOL_BUTTON } from "../ui/buttonStyles.ts";
import { LIST_CARD } from "../ui/listStyles.ts";
import { Section } from "../ui/Section.tsx";

function pageSpaceBadge(pageSpaceId: string | null, spaces: readonly SpaceWithMeta[]): ReactNode {
  if (pageSpaceId === null) return "No Space";
  const found = spaces.find(({ space }) => space.id === pageSpaceId)?.space.name;
  return found ? (
    <>
      In <Bidi className="b4-bidi">{found}</Bidi>
    </>
  ) : (
    "In another Space"
  );
}

/** The pages that belong to an item. */
export function ItemPages(props: {
  pages: readonly LinkedPageSummary[];
  itemSpaceId: string | null;
  spaces: readonly SpaceWithMeta[];
  canAdd?: boolean;
  isBusy: boolean;
  onAdd: () => void;
  onOpenPage: (page: LinkedPageSummary) => void;
}) {
  const { pages, itemSpaceId, spaces, canAdd = true } = props;
  if (pages.length === 0) return null;
  return (
    <Section
      title="Pages"
      count={pages.length}
      action={
        canAdd ? (
          <button
            type="button"
            aria-label="Add a page"
            disabled={props.isBusy}
            onClick={props.onAdd}
            className={TOOL_BUTTON}
          >
            <Plus className="h-3.5 w-3.5" />
            Add
          </button>
        ) : undefined
      }
    >
      <ul aria-label="Pages" className={LIST_CARD}>
        {pages.map((page) => (
          <li key={page.id}>
            <button
              type="button"
              onClick={() => props.onOpenPage(page)}
              className="group flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-ink-primary -outline-offset-2"
            >
              <FileText className="h-3.5 w-3.5 shrink-0 text-ink-secondary" />
              <span className="b4-bidi min-w-0 truncate group-hover:underline">{page.title}</span>
              {page.spaceId !== itemSpaceId && (
                <span className="ml-auto shrink-0 rounded bg-surface-hover px-1.5 py-0.5 text-[11px] text-ink-secondary">
                  {pageSpaceBadge(page.spaceId, spaces)}
                </span>
              )}
            </button>
          </li>
        ))}
      </ul>
    </Section>
  );
}

import type { PageBacklink } from "@b4work/contracts";
import { Calendar, CheckCircle2, Circle, FileText } from "lucide-react";
import { LIST_CARD } from "../../ui/listStyles.ts";
import { Section } from "../../ui/Section.tsx";

/** The pages and items that link to a page. */
export function PageMentions(props: {
  mentions: readonly PageBacklink[];
  onOpenPage: (page: { id: string; spaceId: string | null }) => void;
  onOpenItem: (itemId: string) => void;
}) {
  return (
    <Section title="Mentioned in" count={props.mentions.length}>
      <ul className={LIST_CARD}>
        {props.mentions.map((mention) => {
          const isPage = mention.entityType === "page";
          const PageIcon = mention.kind === "daily_log" ? Calendar : FileText;
          const ItemIcon = mention.completed ? CheckCircle2 : Circle;
          const Icon = isPage ? PageIcon : ItemIcon;
          return (
            <li key={`${mention.entityType}-${mention.id}`}>
              <button
                type="button"
                onClick={() => (isPage ? props.onOpenPage(mention) : props.onOpenItem(mention.id))}
                className="flex w-full items-start gap-2.5 px-3 py-2.5 text-left -outline-offset-2 hover:bg-surface-hover"
              >
                <Icon className="mt-0.5 h-4 w-4 shrink-0 text-ink-secondary" />
                <span className="min-w-0 flex-1">
                  <span className="b4-bidi block truncate text-sm text-ink-primary">
                    {mention.title}
                  </span>
                  {mention.snippet && (
                    <span className="b4-bidi mt-0.5 line-clamp-2 text-xs text-ink-secondary">
                      {mention.snippet}
                    </span>
                  )}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </Section>
  );
}

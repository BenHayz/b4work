import type { Item } from "@b4work/contracts";
import { Plus, X } from "lucide-react";
import { Bidi } from "../ui/BidiText.tsx";
import { TOOL_BUTTON } from "../ui/buttonStyles.ts";
import { Badge, ParentBadge } from "../ui/ItemBadges.tsx";
import { LIST_CARD } from "../ui/listStyles.ts";
import { Section } from "../ui/Section.tsx";
import { ThingIcon } from "../ui/ThingIcon.tsx";
import type { PartProps } from "./partProps.ts";

/** What has to be done before an item, and what can only be done after it. */
export function ItemBlockers(
  props: Pick<PartProps, "item" | "bootstrap" | "actions"> & {
    blockedBy: readonly Item[];
    blocking: readonly Item[];
    onAdd: () => void;
    onOpenItem: (itemId: string) => void;
  },
) {
  const { item, bootstrap, actions, blockedBy, blocking } = props;

  /** From now on, `later` can be done before `first`. */
  const separate = (later: Item, first: Item) =>
    actions.change(
      later,
      ({ blockedByIds }) => ({ blockedByIds: blockedByIds.filter((id) => id !== first.id) }),
      `"${later.title}" isn't blocked by "${first.title}" any more`,
    );

  const list = (label: string, items: readonly Item[], onRemove: (other: Item) => void) => (
    <ul aria-label={label} className={LIST_CARD}>
      {items.map((other) => {
        const entry = bootstrap.spaces.find(({ space }) => space.id === other.spaceId);
        const group = entry?.statuses.find(({ id }) => id === other.statusId)?.group;
        const isDone =
          Boolean(other.completedAt ?? other.archivedAt) ||
          group === "done" ||
          group === "canceled";
        return (
          <li key={other.id} className="flex items-center gap-2 py-1 pr-1.5 pl-3 text-xs">
            <button
              type="button"
              aria-label={
                other.parentTitle ? `${other.title}, part of ${other.parentTitle}` : undefined
              }
              onClick={() => props.onOpenItem(other.id)}
              className="group flex min-w-0 flex-1 items-center gap-2 rounded py-1 text-left focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
            >
              <ThingIcon type="item" isDone={isDone} color={entry?.space.color} />
              <span
                className={`b4-bidi min-w-0 truncate group-hover:underline ${
                  isDone ? "text-ink-muted line-through" : "text-ink-primary"
                }`}
              >
                {other.title}
              </span>
              <ParentBadge item={other} />
              {entry && other.spaceId !== item.spaceId && (
                <Badge>
                  <Bidi className="b4-bidi">{entry.space.name}</Bidi>
                </Badge>
              )}
            </button>
            <button
              type="button"
              aria-label={`Remove "${other.title}"`}
              title="Remove"
              onClick={() => onRemove(other)}
              className={TOOL_BUTTON}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </li>
        );
      })}
    </ul>
  );

  return (
    <>
      {blockedBy.length > 0 && (
        <Section
          title="Blocked by"
          count={blockedBy.length}
          action={
            <button
              type="button"
              aria-label="Add a blocker"
              onClick={props.onAdd}
              className={TOOL_BUTTON}
            >
              <Plus className="h-3.5 w-3.5" />
              Add
            </button>
          }
        >
          {list("Blocked by", blockedBy, (other) => separate(item, other))}
        </Section>
      )}
      {blocking.length > 0 && (
        <Section title="Blocks" count={blocking.length}>
          {list("Blocks", blocking, (other) => separate(other, item))}
        </Section>
      )}
    </>
  );
}

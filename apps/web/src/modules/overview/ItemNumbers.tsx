import type { SpaceOverview } from "@b4work/contracts";
import {
  OPEN_ITEM_FACTS,
  type OpenItemFact,
  openItemsWithSubtasksLabel,
} from "@b4work/contracts/spaceOverview";
import type { ReactNode } from "react";
import { Section } from "../../ui/Section.tsx";
import type { SpaceFilters } from "../board/spaceFilters.ts";

/** What the list shows for each number. It has to be as many. */
const FILTERS: Record<OpenItemFact, Partial<SpaceFilters>> = {
  overdue: { dueWindows: ["overdue"] },
  dueNext7Days: { dueWindows: ["next_7d"] },
  blocked: { blockedState: "blocked" },
  withAgents: { waitingOn: ["agent"] },
  withOthers: { waitingOn: ["other"] },
  later: { waitingOn: ["date"] },
};

/** How many items a Space has. Each number opens the items behind it, where there is a list. */
export function ItemNumbers(props: {
  overview: SpaceOverview;
  onShowItems?: (filters: Partial<SpaceFilters>) => void;
}) {
  const { overview, onShowItems } = props;
  const { open } = overview;
  const statuses = overview.statuses.filter(({ items }) => items > 0);
  const facts = OPEN_ITEM_FACTS.filter(({ key }) => open[key] > 0);
  const show = (filters: Partial<SpaceFilters>) => onShowItems && (() => onShowItems(filters));
  return (
    <Section title="Items" count={statuses.reduce((sum, { items }) => sum + items, 0)}>
      {statuses.length > 1 && (
        <div aria-hidden="true" className="flex h-2 gap-0.5 overflow-hidden rounded-full">
          {statuses.map(({ id, color, items }) => (
            <div
              key={id}
              className="min-w-1 basis-0"
              style={{ backgroundColor: color, flexGrow: items }}
            />
          ))}
        </div>
      )}
      <ul className="flex flex-wrap gap-1.5 pt-1">
        {statuses.map(({ id, name, color, items }) => (
          <NumberChip key={id} count={items} onClick={show({ statusIds: [id] })}>
            <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: color }} />
            <span className="b4-bidi truncate">{name}</span>
          </NumberChip>
        ))}
      </ul>
      {facts.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <p className="text-xs text-ink-secondary">{openItemsWithSubtasksLabel(open.total)}:</p>
          <ul className="flex flex-wrap gap-1.5">
            {facts.map(({ key, label }) => (
              <NumberChip key={key} count={open[key]} onClick={show(FILTERS[key])}>
                <span className={key === "overdue" ? "text-warning" : undefined}>{label}</span>
              </NumberChip>
            ))}
          </ul>
        </div>
      )}
    </Section>
  );
}

const CHIP =
  "inline-flex max-w-full items-center gap-1.5 rounded-full border border-border-subtle bg-surface-elevated px-2.5 py-1 text-xs text-ink-secondary";

function NumberChip(props: { count: number; onClick?: () => void; children: ReactNode }) {
  const { count, onClick, children } = props;
  const content = (
    <>
      {children} <span className="text-ink-primary tabular-nums">{count}</span>
    </>
  );
  return (
    <li className="max-w-full">
      {onClick ? (
        <button
          type="button"
          onClick={onClick}
          className={`${CHIP} focus-visible:outline-hidden hover:border-border-strong hover:bg-surface-hover hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent`}
        >
          {content}
        </button>
      ) : (
        <span className={CHIP}>{content}</span>
      )}
    </li>
  );
}

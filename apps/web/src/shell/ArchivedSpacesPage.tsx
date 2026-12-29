import type { BootstrapPayload, SpaceWithMeta } from "@b4work/contracts";
import { countOf } from "@b4work/contracts/words";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Archive, ArchiveRestore } from "lucide-react";
import { api } from "../lib/api.ts";
import { formatHumanDateKey, getLocalDateKey } from "../lib/date.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { archivedSpaces } from "../lib/spaces.ts";
import { useUndoableChange } from "../lib/useUndoableChange.ts";
import { Bidi } from "../ui/BidiText.tsx";
import { SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { LIST_CARD } from "../ui/listStyles.ts";

/** All archived Spaces in one place, with links to view them and one-click unarchive. */
export function ArchivedSpacesPage(props: { bootstrap: BootstrapPayload }) {
  const archived = archivedSpaces(props.bootstrap.spaces).sort((a, b) =>
    (b.space.archivedAt ?? "").localeCompare(a.space.archivedAt ?? ""),
  );

  return (
    <div className="mx-auto max-w-4xl space-y-5">
      <header className="space-y-1">
        <h1 className="text-xl font-semibold text-ink-primary">Archived Spaces</h1>
        <p className="text-sm text-ink-secondary">
          Finished projects and areas you put away. Their completed items, focus time, and pages
          stay in Metrics, Weekly review, and search.
        </p>
      </header>

      {archived.length === 0 ? (
        <div className="rounded-lg border border-border-subtle bg-surface-elevated p-6 text-sm text-ink-secondary">
          <p className="flex items-center gap-2 font-medium text-ink-primary">
            <Archive className="h-4 w-4 text-ink-muted" />
            No archived Spaces
          </p>
          <p className="mt-1">
            When a project ends, archive its Space from the sidebar menu or Space settings to take
            it out of the sidebar while keeping its history.
          </p>
        </div>
      ) : (
        <ul className={`${LIST_CARD} divide-y divide-border-subtle`}>
          {archived.map((entry) => (
            <ArchivedSpaceRow key={entry.space.id} entry={entry} />
          ))}
        </ul>
      )}
    </div>
  );
}

function ArchivedSpaceRow({ entry }: { entry: SpaceWithMeta }) {
  const { space, itemCount } = entry;
  const queryClient = useQueryClient();
  const change = useUndoableChange();
  const archivedDay = space.archivedAt
    ? formatHumanDateKey(getLocalDateKey(new Date(space.archivedAt)))
    : null;

  return (
    <li className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
      <div className="min-w-0 flex-1 space-y-0.5">
        <Link
          to="/s/$slug"
          params={{ slug: space.slug }}
          className="inline-flex max-w-full items-center gap-2 rounded text-sm font-medium text-ink-primary hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
        >
          <span
            className="h-2.5 w-2.5 shrink-0 rounded-full"
            style={{ backgroundColor: space.color }}
          />
          <Bidi className="b4-bidi truncate">{space.name}</Bidi>
        </Link>
        {space.description && (
          <p className="b4-bidi truncate text-xs text-ink-secondary">{space.description}</p>
        )}
        <p className="text-xs text-ink-muted">
          {[
            archivedDay ? `Archived on ${archivedDay}` : "Archived",
            itemCount > 0 ? countOf(itemCount, "open item") : null,
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <Link to="/s/$slug" params={{ slug: space.slug }} className={SECONDARY_BUTTON}>
          Open
        </Link>
        <button
          type="button"
          disabled={change.isPending}
          onClick={() =>
            change.mutate({
              topic: `space:${space.id}:archivedAt`,
              run: async (options) => {
                const { space: updated } = await api.updateSpace(
                  space.id,
                  { archivedAt: null },
                  options,
                );
                queryClient.setQueriesData<BootstrapPayload>(
                  { queryKey: queryKeys.bootstrapPrefix },
                  (loaded) =>
                    loaded && {
                      ...loaded,
                      spaces: loaded.spaces.map((item) =>
                        item.space.id === space.id ? { ...item, space: updated } : item,
                      ),
                    },
                );
                return `Unarchived the Space “${space.name}”`;
              },
            })
          }
          className={SECONDARY_BUTTON}
        >
          <ArchiveRestore className="h-3.5 w-3.5" />
          Unarchive
        </button>
      </div>
    </li>
  );
}

import type { Page, SpaceWithMeta } from "@b4work/contracts";
import { FileText } from "lucide-react";
import { momentInWords } from "../lib/date.ts";
import { Bidi } from "./BidiText.tsx";
import { SECONDARY_BUTTON } from "./buttonStyles.ts";
import { Dialog } from "./Dialog.tsx";
import { PlaceIcon } from "./PlaceIcon.tsx";

/**
 * Shown when a user clicks `[[Title]]` and several pages share that title with no single
 * same-Space match.
 */
export function ChoosePageDialog(props: {
  choice: { title: string; heading?: string; pages: readonly Page[] } | null;
  spaces: readonly SpaceWithMeta[];
  onPick: (page: Page) => void;
  onClose: () => void;
}) {
  const { choice } = props;
  if (!choice) return null;

  const spaceById = new Map(props.spaces.map(({ space }) => [space.id, space]));

  return (
    <Dialog
      title={`Which “${choice.title}” page?`}
      onClose={props.onClose}
      actions={
        <button type="button" onClick={props.onClose} className={SECONDARY_BUTTON}>
          Cancel
        </button>
      }
    >
      <p className="mb-3 text-xs text-ink-secondary">
        Several pages are called “<Bidi>{choice.title}</Bidi>”. Pick the one you want to open.
      </p>
      <ul className="space-y-1.5">
        {choice.pages.map((page) => {
          const space = page.spaceId ? spaceById.get(page.spaceId) : undefined;
          return (
            <li key={page.id}>
              <button
                type="button"
                onClick={() => props.onPick(page)}
                className="flex w-full items-center gap-2.5 rounded-lg border border-border-subtle bg-surface-card px-3 py-2 text-left transition-colors hover:border-border-strong hover:bg-surface-hover focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
              >
                <FileText className="h-4 w-4 shrink-0 text-ink-secondary" />
                <span className="min-w-0 flex-1">
                  <span className="b4-bidi block truncate text-sm font-medium text-ink-primary">
                    <Bidi>{page.title}</Bidi>
                  </span>
                  <span className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-ink-secondary">
                    <span className="inline-flex items-center gap-1">
                      {space && <PlaceIcon color={space.color} />}
                      <Bidi>{space ? space.name : "No Space"}</Bidi>
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="text-ink-muted">Edited {momentInWords(page.updatedAt)}</span>
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </Dialog>
  );
}

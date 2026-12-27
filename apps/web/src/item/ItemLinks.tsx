import {
  type ItemLink,
  type ItemLinkKind,
  MAX_ITEM_LINKS,
  MAX_ITEM_LINK_TITLE_LEN,
  inferItemLinkKind,
  readItemLinks,
  validateItemLinkUrl,
} from "@b4work/contracts/itemLinks";
import {
  CircleDot,
  FileText,
  GitCommitHorizontal,
  GitPullRequest,
  Globe,
  type LucideIcon,
  Plus,
  X,
} from "lucide-react";
import { useState } from "react";
import { completeAddress, shortAddress } from "../lib/addresses.ts";
import { createClientBatchId } from "../lib/batchId.ts";
import { Section } from "../ui/Section.tsx";
import { QUIET_BUTTON, SECONDARY_BUTTON, TOOL_BUTTON } from "../ui/buttonStyles.ts";
import { FIELD } from "../ui/fieldStyles.ts";
import { LIST_CARD } from "../ui/listStyles.ts";
import type { PartProps } from "./partProps.ts";

const ICONS: Record<ItemLinkKind, LucideIcon> = {
  pr: GitPullRequest,
  issue: CircleDot,
  doc: FileText,
  commit: GitCommitHorizontal,
  url: Globe,
};

/** Pages elsewhere that belong to an item. */
export function ItemLinks(
  props: Pick<PartProps, "item" | "actions" | "save"> & {
    /** Someone has just asked for it, to add the first one. */
    startsAdding: boolean;
  },
) {
  const { item, actions, save } = props;
  const [isAdding, setIsAdding] = useState(props.startsAdding);
  const links = readItemLinks(item.meta);

  /** Another window or an agent can add links at the same time. */
  const without =
    (id: string, ...more: ItemLink[]) =>
    ({ meta }: Pick<typeof item, "meta">) => ({
      meta: {
        ...meta,
        links: [...readItemLinks(meta).filter((link) => link.id !== id), ...more],
      },
    });

  return (
    <Section
      title="Links"
      count={links.length}
      action={
        !isAdding &&
        links.length < MAX_ITEM_LINKS && (
          <button
            type="button"
            aria-label="Add a link"
            onClick={() => setIsAdding(true)}
            className={TOOL_BUTTON}
          >
            <Plus className="h-3.5 w-3.5" />
            Add
          </button>
        )
      }
    >
      {links.length > 0 && (
        <ul aria-label="Links" className={LIST_CARD}>
          {links.map((link) => {
            const Icon = ICONS[link.kind];
            const name = link.title ?? link.url;
            return (
              <li key={link.id} className="flex items-center gap-2 py-1 pr-1.5 pl-3 text-xs">
                <Icon className="h-3.5 w-3.5 shrink-0 text-ink-secondary" />
                <a
                  href={link.url}
                  target="_blank"
                  rel="noreferrer"
                  title={link.url}
                  className="text-link min-w-0 flex-1 truncate rounded py-1 outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-accent"
                >
                  {name}
                </a>
                <button
                  type="button"
                  aria-label={`Remove the link "${name}"`}
                  title="Remove"
                  onClick={() =>
                    actions.change(item, without(link.id), `Removed the link "${name}"`)
                  }
                  className={TOOL_BUTTON}
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {isAdding && (
        <AddLink
          onAdd={(link) => {
            void save(without(link.id, link));
            setIsAdding(false);
          }}
          onCancel={() => setIsAdding(false)}
        />
      )}
    </Section>
  );
}

function AddLink(props: { onAdd: (link: ItemLink) => void; onCancel: () => void }) {
  const [address, setAddress] = useState("");
  const [name, setName] = useState("");
  const [isWrong, setIsWrong] = useState(false);

  function add() {
    const checked = validateItemLinkUrl(completeAddress(address));
    if (!checked.ok) {
      setIsWrong(true);
      return;
    }
    const { url } = checked;
    props.onAdd({
      id: createClientBatchId(),
      url,
      title: name.trim() || shortAddress(url).slice(0, MAX_ITEM_LINK_TITLE_LEN),
      kind: inferItemLinkKind(url),
    });
  }

  return (
    <form
      aria-label="New link"
      className="space-y-2 rounded-lg border border-border-subtle p-3"
      onSubmit={(event) => {
        event.preventDefault();
        add();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault(); // So that the panel stays open
        props.onCancel();
      }}
    >
      <label className="block space-y-1 text-xs text-ink-secondary">
        Address
        <input
          // biome-ignore lint/a11y/noAutofocus: someone has just asked for it
          autoFocus
          required
          inputMode="url"
          autoCapitalize="none"
          spellCheck={false}
          placeholder="example.com/plan"
          value={address}
          aria-invalid={isWrong}
          onChange={(event) => {
            setAddress(event.target.value);
            setIsWrong(false);
          }}
          className={FIELD}
        />
      </label>
      {isWrong && (
        <p role="alert" className="text-xs text-danger">
          That is not a web address, such as example.com/plan.
        </p>
      )}
      <label className="block space-y-1 text-xs text-ink-secondary">
        Name (optional)
        <input
          maxLength={MAX_ITEM_LINK_TITLE_LEN}
          value={name}
          onChange={(event) => setName(event.target.value)}
          className={FIELD}
        />
      </label>
      <div className="flex justify-end gap-2">
        <button type="button" onClick={props.onCancel} className={QUIET_BUTTON}>
          Cancel
        </button>
        <button type="submit" disabled={!address.trim()} className={SECONDARY_BUTTON}>
          Add
        </button>
      </div>
    </form>
  );
}

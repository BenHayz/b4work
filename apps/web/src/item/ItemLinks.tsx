import {
  type ItemLink,
  type ItemLinkKind,
  inferItemLinkKind,
  MAX_ITEM_LINK_TITLE_LEN,
  MAX_ITEM_LINKS,
  readItemLinks,
  validateItemLinkUrl,
} from "@b4work/contracts/itemLinks";
import {
  CircleDot,
  Copy,
  FileText,
  GitCommitHorizontal,
  GitPullRequest,
  Globe,
  type LucideIcon,
  Pencil,
  Plus,
  Trash2,
} from "lucide-react";
import { useRef, useState } from "react";
import { flushSync } from "react-dom";
import { completeAddress, shortAddress } from "../lib/addresses.ts";
import { createClientBatchId } from "../lib/batchId.ts";
import { useCopyText } from "../lib/useCopyText.ts";
import { QUIET_BUTTON, SECONDARY_BUTTON, TOOL_BUTTON } from "../ui/buttonStyles.ts";
import { FIELD } from "../ui/fieldStyles.ts";
import { LIST_CARD } from "../ui/listStyles.ts";
import { Menu } from "../ui/Menu.tsx";
import { Section } from "../ui/Section.tsx";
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
  const copyText = useCopyText();
  const [isAdding, setIsAdding] = useState(props.startsAdding);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [limitNotice, setLimitNotice] = useState(false);
  const addButtonRef = useRef<HTMLButtonElement | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);
  const links = readItemLinks(item.meta);
  const atLimit = links.length >= MAX_ITEM_LINKS;

  function closeAddForm(): void {
    flushSync(() => setIsAdding(false));
    addButtonRef.current?.focus();
  }

  function closeEditForm(linkId: string): void {
    flushSync(() => setEditingId(null));
    const escaped =
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(linkId)
        : linkId.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
    const target =
      listRef.current?.querySelector<HTMLElement>(`[data-link-id="${escaped}"] a`) ??
      listRef.current?.querySelector<HTMLElement>(`[data-link-id="${escaped}"] button`) ??
      addButtonRef.current;
    target?.focus();
  }

  if (limitNotice && !atLimit) {
    setLimitNotice(false);
  }

  /** Another window or an agent can add links at the same time. */
  const without =
    (id: string, ...more: ItemLink[]) =>
    ({ meta }: Pick<typeof item, "meta">) => ({
      meta: {
        ...meta,
        links: [...readItemLinks(meta).filter((link) => link.id !== id), ...more],
      },
    });

  /** Replaces an existing link in place so its order in the list stays put. */
  const replace =
    (updated: ItemLink) =>
    ({ meta }: Pick<typeof item, "meta">) => {
      const current = readItemLinks(meta);
      const exists = current.some((link) => link.id === updated.id);
      return {
        meta: {
          ...meta,
          links: exists
            ? current.map((link) => (link.id === updated.id ? updated : link))
            : [...current, updated],
        },
      };
    };

  return (
    <Section
      title="Links"
      count={links.length}
      action={
        !isAdding && (
          <button
            ref={addButtonRef}
            type="button"
            aria-label="Add a link"
            title={atLimit ? `At most ${MAX_ITEM_LINKS} links per item` : undefined}
            onClick={() => {
              if (atLimit) {
                setLimitNotice(true);
                return;
              }
              setLimitNotice(false);
              setEditingId(null);
              setIsAdding(true);
            }}
            className={TOOL_BUTTON}
          >
            <Plus className="h-3.5 w-3.5" />
            Add
          </button>
        )
      }
    >
      {links.length > 0 && (
        <ul ref={listRef} aria-label="Links" className={LIST_CARD}>
          {links.map((link) => {
            const Icon = ICONS[link.kind];
            const name = link.title ?? link.url;
            if (editingId === link.id) {
              return (
                <li key={link.id} data-link-id={link.id} className="p-2">
                  <LinkForm
                    mode="edit"
                    initial={link}
                    onSubmit={(updated) => {
                      const updatedName = updated.title ?? updated.url;
                      actions.change(item, replace(updated), `Changed the link "${updatedName}"`);
                      closeEditForm(link.id);
                    }}
                    onCancel={() => closeEditForm(link.id)}
                  />
                </li>
              );
            }
            return (
              <li
                key={link.id}
                data-link-id={link.id}
                className="flex items-center gap-2 py-1 pr-1.5 pl-3 text-xs"
              >
                <Icon className="h-3.5 w-3.5 shrink-0 text-ink-secondary" />
                <a
                  href={link.url}
                  target="_blank"
                  rel="noreferrer"
                  title={link.url}
                  className="b4-bidi text-link min-w-0 flex-1 truncate rounded py-1 focus-visible:outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-accent"
                >
                  {name}
                </a>
                <Menu
                  label={`Actions for the link "${name}"`}
                  groups={[
                    {
                      entries: [
                        {
                          label: "Change…",
                          icon: Pencil,
                          onSelect: () => {
                            setIsAdding(false);
                            setLimitNotice(false);
                            setEditingId(link.id);
                          },
                        },
                        {
                          label: "Copy address",
                          icon: Copy,
                          onSelect: () =>
                            void copyText(link.url, "the address", `It is ${link.url}.`),
                        },
                      ],
                    },
                    {
                      entries: [
                        {
                          label: "Remove",
                          icon: Trash2,
                          danger: true,
                          onSelect: () =>
                            actions.change(item, without(link.id), `Removed the link "${name}"`),
                        },
                      ],
                    },
                  ]}
                />
              </li>
            );
          })}
        </ul>
      )}
      {limitNotice && atLimit && (
        <p role="alert" className="text-xs text-ink-secondary">
          At most {MAX_ITEM_LINKS} links per item. Change or remove one to add another.
        </p>
      )}
      {isAdding && (
        <LinkForm
          mode="add"
          onSubmit={(link) => {
            void save(without(link.id, link));
            closeAddForm();
          }}
          onCancel={closeAddForm}
        />
      )}
    </Section>
  );
}

function LinkForm(props: {
  mode: "add" | "edit";
  initial?: ItemLink;
  onSubmit: (link: ItemLink) => void;
  onCancel: () => void;
}) {
  const { mode, initial } = props;
  const [address, setAddress] = useState(initial?.url ?? "");
  const [name, setName] = useState(initial?.title ?? "");
  const [isWrong, setIsWrong] = useState(false);

  function submit() {
    const checked = validateItemLinkUrl(completeAddress(address), { allowAppSchemes: true });
    if (!checked.ok) {
      setIsWrong(true);
      return;
    }
    const { url } = checked;
    const trimmedName = name.trim();
    const title = trimmedName || shortAddress(url).slice(0, MAX_ITEM_LINK_TITLE_LEN);
    const kind = initial && url === initial.url ? initial.kind : inferItemLinkKind(url);
    props.onSubmit({
      id: initial?.id ?? createClientBatchId(),
      url,
      title,
      kind,
    });
  }

  return (
    <form
      aria-label={mode === "add" ? "New link" : "Change link"}
      className="space-y-2 rounded-lg border border-border-subtle p-3"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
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
          dir="ltr"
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
          Enter a web address (such as example.com/plan) or a message:, obsidian:, or notion: link.
        </p>
      )}
      <label className="block space-y-1 text-xs text-ink-secondary">
        Name (optional)
        <input
          dir="auto"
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
          {mode === "add" ? "Add" : "Save"}
        </button>
      </div>
    </form>
  );
}

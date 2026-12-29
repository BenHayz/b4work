import type { Label } from "@b4work/contracts";
import { normalizeLabelName, sanitizeLabelColor } from "@b4work/contracts/labels";
import { useQueryClient } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api } from "../lib/api.ts";
import { isDuplicateGlobalLabel, pickLabelColor } from "../lib/labels.ts";
import { queueItemUpdate } from "../lib/useItemMutations.ts";
import { useUndoableChange } from "../lib/useUndoableChange.ts";
import { Bidi } from "../ui/BidiText.tsx";
import { TOOL_BUTTON } from "../ui/buttonStyles.ts";
import { FIELD } from "../ui/fieldStyles.ts";
import { LabelPill } from "../ui/LabelPill.tsx";
import { usePopover } from "../ui/usePopover.ts";
import { Field } from "./Field.tsx";
import type { PartProps } from "./partProps.ts";

const ENTRY =
  "flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-ink-primary hover:bg-surface-hover disabled:opacity-50 pointer-coarse:py-2.5";

/** The labels of an item. One field finds a label, and makes it if there is none. */
export function LabelsField(props: PartProps & { opensItself: boolean }) {
  const { item, bootstrap, opensItself, save } = props;
  const queryClient = useQueryClient();
  const change = useUndoableChange();
  const { open, setOpen, rootRef, triggerRef } = usePopover();
  const [typed, setTyped] = useState("");
  const submittingRef = useRef(false);
  useEffect(() => {
    if (opensItself) setOpen(true);
  }, [opensItself, setOpen]);
  useEffect(() => {
    if (!open) setTyped("");
  }, [open]);

  const name = typed.trim().replaceAll(/\s+/g, " ");
  const wanted = normalizeLabelName(name);
  const labels = bootstrap.labels.filter(
    ({ spaceId }) => spaceId === null || spaceId === item.spaceId,
  );
  const position = (label: Label) => normalizeLabelName(label.name).indexOf(wanted);
  const matches = labels
    .filter((label) => position(label) >= 0)
    .sort((a, b) => position(a) - position(b));
  const isNew = wanted !== "" && !labels.some((label) => normalizeLabelName(label.name) === wanted);
  const [first] = matches;

  function put(label: Label, isOn: boolean) {
    void save(({ labelIds }) => ({
      labelIds: isOn
        ? [...new Set([...labelIds, label.id])]
        : labelIds.filter((id) => id !== label.id),
    }));
  }

  function create(targetSpaceId: string | null = item.spaceId) {
    if (!wanted || submittingRef.current || change.isPending) return;
    submittingRef.current = true;
    const labelName = name;
    setTyped("");
    change.mutate(
      {
        run: async (options) => {
          const color = pickLabelColor(labels);
          const { label } = await api.createLabel(
            { spaceId: targetSpaceId, name: labelName, color },
            options,
          );
          await queueItemUpdate(
            queryClient,
            item.id,
            ({ labelIds }) => ({ labelIds: [...new Set([...labelIds, label.id])] }),
            options,
          );
          return targetSpaceId === null
            ? `Added the label “${label.name}” for all Spaces`
            : `Added the label “${label.name}”`;
        },
      },
      {
        onError: () => setTyped((current) => current || labelName),
        onSettled: () => {
          submittingRef.current = false;
        },
      },
    );
  }

  return (
    <Field label="Labels">
      <div ref={rootRef} className="relative">
        <div className="flex min-h-7 flex-wrap items-center gap-1 pl-1.75">
          {item.labelIds.map((id) => {
            const label = bootstrap.labels.find((each) => each.id === id);
            return label && <LabelPill key={id} label={label} onRemove={() => put(label, false)} />;
          })}
          <button
            ref={triggerRef}
            type="button"
            aria-label="Choose labels"
            title="Choose labels"
            aria-expanded={open}
            onClick={() => setOpen((isOpen) => !isOpen)}
            className={`${TOOL_BUTTON} first:-ml-1.75`}
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </div>
        {open && (
          <dialog
            open
            aria-label="Choose labels"
            className="absolute inset-x-0 top-full z-20 m-0 mt-1 w-full rounded-lg border border-border-strong bg-surface-elevated p-1 text-ink-primary shadow-xl"
          >
            <input
              autoFocus
              dir="auto"
              aria-label="Find or add a label"
              placeholder="Find or add a label"
              maxLength={48}
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Enter" || event.nativeEvent.isComposing || !wanted) return;
                event.preventDefault();
                if (first) {
                  put(first, !item.labelIds.includes(first.id));
                  setTyped("");
                } else create();
              }}
              className={FIELD}
            />
            <fieldset aria-label="Labels" className="mt-1 max-h-48 overflow-y-auto empty:hidden">
              {matches.map((label) => (
                <label
                  key={label.id}
                  className={`${ENTRY} cursor-pointer ${
                    // What the Enter key takes
                    wanted && label === first ? "bg-surface-hover" : ""
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={item.labelIds.includes(label.id)}
                    onChange={(event) => put(label, event.target.checked)}
                    className="h-3.5 w-3.5 accent-accent"
                  />
                  <span
                    className="h-2 w-2 shrink-0 rounded-full"
                    style={{ backgroundColor: sanitizeLabelColor(label.color) }}
                  />
                  <span className="b4-bidi min-w-0 truncate">{label.name}</span>
                  {isDuplicateGlobalLabel(label, labels) && (
                    <span className="ml-auto shrink-0 text-2xs text-ink-secondary">
                      In all Spaces
                    </span>
                  )}
                </label>
              ))}
            </fieldset>
            {isNew ? (
              item.spaceId === null ? (
                <button
                  type="button"
                  disabled={change.isPending}
                  onClick={() => create(null)}
                  className={ENTRY}
                >
                  <Plus className="h-3.5 w-3.5 shrink-0" />
                  <span className="min-w-0 truncate">
                    Add “<Bidi>{name}</Bidi>” (for all Spaces)
                  </span>
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    disabled={change.isPending}
                    onClick={() => create(item.spaceId)}
                    className={ENTRY}
                  >
                    <Plus className="h-3.5 w-3.5 shrink-0" />
                    <span className="min-w-0 truncate">
                      Add “<Bidi>{name}</Bidi>”
                    </span>
                  </button>
                  <button
                    type="button"
                    disabled={change.isPending}
                    onClick={() => create(null)}
                    className={ENTRY}
                  >
                    <Plus className="h-3.5 w-3.5 shrink-0" />
                    <span className="min-w-0 truncate">
                      Add “<Bidi>{name}</Bidi>” for all Spaces
                    </span>
                  </button>
                </>
              )
            ) : (
              labels.length === 0 && (
                <p className="px-2 py-1.5 text-xs text-ink-secondary">
                  There are no labels yet. Type a name to add one.
                </p>
              )
            )}
          </dialog>
        )}
      </div>
    </Field>
  );
}

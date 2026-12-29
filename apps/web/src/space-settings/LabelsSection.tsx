import type { Label, SpaceWithMeta } from "@b4work/contracts";
import { normalizeLabelName, sanitizeLabelColor } from "@b4work/contracts/labels";
import { countOf } from "@b4work/contracts/words";
import { Plus } from "lucide-react";
import { useState } from "react";
import { api } from "../lib/api.ts";
import { pickLabelColor } from "../lib/labels.ts";
import { useUndoableChange } from "../lib/useUndoableChange.ts";
import { SettingsCard } from "../settings/SettingsCard.tsx";
import { Bidi, BidiSentence } from "../ui/BidiText.tsx";
import { SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { ColorChoice } from "../ui/ColorChoice.tsx";
import { FormDialog } from "../ui/FormDialog.tsx";
import { FIELD } from "../ui/fieldStyles.ts";
import { SettingsList } from "./SettingsList.tsx";
import type { SectionProps } from "./sections.ts";

const listFormat = new Intl.ListFormat("en");

function formatLabelDetail(label: Label): string | undefined {
  const usage =
    label.totalCount === undefined
      ? undefined
      : label.totalCount === 0
        ? "0 items"
        : `${countOf(label.totalCount, "item")}, ${label.openCount ?? 0} open`;
  if (label.spaceId === null) {
    return usage ? `In all Spaces · ${usage}` : "In all Spaces";
  }
  return usage;
}

/** What the items of a Space can be marked with. */
export function LabelsSection({
  entry,
  labels,
  allLabels = labels,
  spaces = [entry],
}: SectionProps) {
  const { space } = entry;
  const change = useUndoableChange();
  const [open, setOpen] = useState<{ label?: Label } | null>(null);
  return (
    <SettingsCard
      title="Labels"
      description="They say what an item is about, whatever its status is. You can filter the items of a Space by them."
      action={
        <button type="button" onClick={() => setOpen({})} className={SECONDARY_BUTTON}>
          <Plus className="h-3.5 w-3.5" />
          Add label
        </button>
      }
    >
      {labels.length > 0 ? (
        <SettingsList
          rows={labels.map((label) => ({
            id: label.id,
            name: label.name,
            color: sanitizeLabelColor(label.color),
            detail: formatLabelDetail(label),
            onEdit: () => setOpen({ label }),
            onDelete: () =>
              change.mutate({
                run: async (options) => {
                  const res = await api.deleteLabel(label.id, options);
                  const count = res.affectedItemCount ?? 0;
                  const viewCount = res.affectedSavedViewCount ?? 0;
                  const base =
                    count > 0
                      ? `Deleted the label “${label.name}” from ${countOf(count, "item")}`
                      : `Deleted the label “${label.name}”`;
                  return viewCount > 0
                    ? `${base}. ${countOf(viewCount, "saved view")} ${viewCount === 1 ? "uses" : "use"} this label.`
                    : base;
                },
              }),
          }))}
        />
      ) : (
        <p className="text-xs text-ink-secondary">No labels yet.</p>
      )}
      {open && (
        <LabelDialog
          spaceId={space.id}
          label={open.label}
          allLabels={allLabels}
          spaces={spaces}
          newColor={pickLabelColor(labels)}
          onClose={() => setOpen(null)}
        />
      )}
    </SettingsCard>
  );
}

/** Adds a label, or changes, promotes, or merges one. */
function LabelDialog(props: {
  spaceId: string;
  label?: Label;
  allLabels: readonly Label[];
  spaces: readonly SpaceWithMeta[];
  /** What a new one starts with. */
  newColor: string;
  onClose: () => void;
}) {
  const { spaceId, label, allLabels, spaces, onClose } = props;
  const change = useUndoableChange({ showsOwnError: true });
  const [name, setName] = useState(label?.name ?? "");
  const [color, setColor] = useState(label ? sanitizeLabelColor(label.color) : props.newColor);
  const [isEverywhere, setIsEverywhere] = useState(false);

  const spaceNames = new Map(spaces.map(({ space }) => [space.id, space.name]));
  const formatSpaceNames = (items: readonly Label[]) =>
    listFormat.format(
      items
        .map((other) =>
          other.spaceId ? (spaceNames.get(other.spaceId) ?? "another Space") : "all Spaces",
        )
        .sort((a, b) => a.localeCompare(b)),
    );

  const trimmed = name.trim();
  const wanted = normalizeLabelName(trimmed);
  const otherLabels = wanted
    ? allLabels.filter(
        (other) => other.id !== label?.id && normalizeLabelName(other.name) === wanted,
      )
    : [];

  // Duplicate detection for New label
  const newSameSpaceMatch = !label
    ? otherLabels.find((other) => other.spaceId === spaceId)
    : undefined;
  const newGlobalMatch = !label ? otherLabels.find((other) => other.spaceId === null) : undefined;
  const newOtherSpaceMatches = !label
    ? otherLabels.filter((other) => other.spaceId !== null && other.spaceId !== spaceId)
    : [];
  const newAllSpaceMatches = !label ? otherLabels.filter((other) => other.spaceId !== null) : [];

  // Collision / promotion detection for Edit label
  const isPromoting = Boolean(label && label.spaceId !== null && isEverywhere);
  const promoteGlobalMatch = isPromoting
    ? otherLabels.find((other) => other.spaceId === null)
    : undefined;
  const promoteSpaceMatches = isPromoting
    ? otherLabels.filter((other) => other.spaceId !== null)
    : [];
  const hasPromoteMatches = Boolean(promoteGlobalMatch) || promoteSpaceMatches.length > 0;

  const sameScopeCollision =
    label && !isPromoting
      ? otherLabels.find((other) => other.spaceId === label.spaceId)
      : undefined;

  function promoteForAllSpaces() {
    const first = newOtherSpaceMatches[0];
    if (!first) return;
    change.mutate({
      run: async (options) => {
        const res = await api.promoteLabel(
          first.id,
          { name: trimmed, color, mergeMatching: true },
          options,
        );
        onClose();
        return res.mergedIds.length > 0
          ? `Combined “${res.label.name}” for all Spaces`
          : `Made “${res.label.name}” a label for all Spaces`;
      },
    });
  }

  function save() {
    const input = { name: trimmed, color };

    if (label) {
      if (isPromoting) {
        change.mutate({
          run: async (options) => {
            const res = await api.promoteLabel(
              label.id,
              { ...input, mergeMatching: hasPromoteMatches },
              options,
            );
            onClose();
            return res.mergedIds.length > 0
              ? `Combined “${res.label.name}” for all Spaces`
              : `Made “${res.label.name}” a label for all Spaces`;
          },
        });
        return;
      }

      if (sameScopeCollision) {
        change.mutate({
          run: async (options) => {
            await api.mergeLabels(
              { sourceIds: [label.id], targetId: sameScopeCollision.id },
              options,
            );
            onClose();
            return `Merged “${label.name}” into “${sameScopeCollision.name}”`;
          },
        });
        return;
      }

      if (input.name === label.name && color === sanitizeLabelColor(label.color)) {
        onClose();
        return;
      }
      change.mutate({
        run: async (options) => {
          await api.updateLabel(label.id, input, options);
          onClose();
          return `Changed the label “${input.name}”`;
        },
      });
      return;
    }

    // Creating a new label
    if (isEverywhere && !newGlobalMatch && newAllSpaceMatches.length > 0) {
      const first = newAllSpaceMatches[0];
      if (!first) return;
      change.mutate({
        run: async (options) => {
          const res = await api.promoteLabel(first.id, { ...input, mergeMatching: true }, options);
          onClose();
          return res.mergedIds.length > 0
            ? `Combined “${res.label.name}” for all Spaces`
            : `Made “${res.label.name}” a label for all Spaces`;
        },
      });
      return;
    }

    change.mutate({
      run: async (options) => {
        await api.createLabel({ spaceId: isEverywhere ? null : spaceId, ...input }, options);
        onClose();
        return isEverywhere
          ? `Added the label “${input.name}” for all Spaces`
          : `Added the label “${input.name}”`;
      },
    });
  }

  const submitLabel = label
    ? isPromoting
      ? hasPromoteMatches
        ? "Merge for all Spaces"
        : "Save"
      : sameScopeCollision
        ? "Merge"
        : "Save"
    : isEverywhere && !newGlobalMatch && newAllSpaceMatches.length > 0
      ? "Merge for all Spaces"
      : "Add label";

  const promoteSpaceList =
    promoteSpaceMatches.length > 0 ? formatSpaceNames(promoteSpaceMatches) : "";
  const promoteMessage = !hasPromoteMatches
    ? null
    : promoteGlobalMatch && promoteSpaceMatches.length > 0
      ? `There is already a “${trimmed}” in all Spaces and in ${promoteSpaceList}. Combine them into one label for all Spaces?`
      : promoteGlobalMatch
        ? `There is already a “${promoteGlobalMatch.name}” in all Spaces. Combine “${label?.name}” into it for all Spaces?`
        : `There is already a “${trimmed}” in ${promoteSpaceList}. Combine ${promoteSpaceMatches.length === 1 ? "it" : "them"} with “${label?.name}” for all Spaces?`;

  const oldCount = label?.totalCount ?? 0;
  const mergeMessage = sameScopeCollision
    ? oldCount > 0
      ? `There is already a label “${sameScopeCollision.name}”. Put “${sameScopeCollision.name}” on the ${countOf(oldCount, "item")} that ${oldCount === 1 ? "has" : "have"} “${label?.name}”, and delete “${label?.name}”?`
      : `There is already a label “${sameScopeCollision.name}”. No items have “${label?.name}”. Merge into “${sameScopeCollision.name}” and delete “${label?.name}”?`
    : null;

  return (
    <FormDialog
      title={label ? "Edit label" : "New label"}
      submitLabel={submitLabel}
      isComplete={trimmed !== ""}
      change={change}
      onSubmit={save}
      onClose={onClose}
    >
      <label className="block space-y-1 text-xs">
        Name
        <input
          required
          dir="auto"
          maxLength={48}
          value={name}
          onChange={(event) => setName(event.target.value)}
          className={FIELD}
        />
      </label>
      <ColorChoice value={color} onChange={setColor} />
      {label?.spaceId === null ? (
        <p className="text-xs">This label is in all Spaces, and changes in all of them.</p>
      ) : (
        <label className="flex w-fit cursor-pointer items-center gap-2 text-xs">
          <input
            type="checkbox"
            checked={isEverywhere}
            onChange={(event) => setIsEverywhere(event.target.checked)}
            className="h-3.5 w-3.5 accent-accent"
          />
          For all Spaces
        </label>
      )}
      {!label &&
        !isEverywhere &&
        !newSameSpaceMatch &&
        !newGlobalMatch &&
        newOtherSpaceMatches.length > 0 && (
          <div className="space-y-2 rounded-md border border-border-strong bg-surface-card p-2.5 text-xs">
            <p className="text-ink-primary">
              There is already a “<Bidi>{trimmed}</Bidi>” in{" "}
              <Bidi>{formatSpaceNames(newOtherSpaceMatches)}</Bidi>. Use one for all Spaces instead?
            </p>
            <button
              type="button"
              disabled={change.isPending}
              onClick={promoteForAllSpaces}
              className={SECONDARY_BUTTON}
            >
              Use one for all Spaces
            </button>
          </div>
        )}
      {!label && !isEverywhere && !newSameSpaceMatch && newGlobalMatch && (
        <p className="text-xs text-ink-secondary">
          There is already a “<Bidi>{newGlobalMatch.name}</Bidi>” in all Spaces.
        </p>
      )}
      {!label && isEverywhere && !newGlobalMatch && newAllSpaceMatches.length > 0 && (
        <p className="rounded-md border border-border-strong bg-surface-card p-2.5 text-xs text-ink-primary">
          There is already a “<Bidi>{trimmed}</Bidi>” in{" "}
          <Bidi>{formatSpaceNames(newAllSpaceMatches)}</Bidi>. Adding it for all Spaces will combine{" "}
          {newAllSpaceMatches.length === 1 ? "it" : "them"} into one label.
        </p>
      )}
      {promoteMessage && (
        <p className="rounded-md border border-border-strong bg-surface-card p-2.5 text-xs text-ink-primary">
          <BidiSentence text={promoteMessage} />
        </p>
      )}
      {mergeMessage && (
        <p className="rounded-md border border-border-strong bg-surface-card p-2.5 text-xs text-ink-primary">
          <BidiSentence text={mergeMessage} />
        </p>
      )}
    </FormDialog>
  );
}

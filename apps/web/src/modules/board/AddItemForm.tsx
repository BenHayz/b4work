import type {
  BootstrapSpaceList,
  Cycle,
  Label,
  SpaceItemTemplate,
  SpaceWithMeta,
} from "@b4work/contracts";
import { useRef, useState } from "react";
import { useTodayDateKey } from "../../lib/date.ts";
import { capturedFields, capturedTemplateOverrides } from "../../lib/quickCapture.ts";
import { parseQuickCapture } from "../../lib/quickParse.ts";
import { useRunItemTemplate } from "../../lib/useRunItemTemplate.ts";
import { ActionPicker } from "../../ui/ActionPicker.tsx";
import { CaptureDetails } from "../../ui/CaptureDetails.tsx";
import { useAddItem } from "./useAddItem.ts";
import type { SpaceFiltersController } from "./useSpaceFilters.ts";

/** One line to add an item to a Space. Understands "!high due:fri", and can start from a template. */
export function AddItemForm(props: {
  entry: SpaceWithMeta;
  /** Adds it to this list of the Space. */
  list?: Pick<BootstrapSpaceList, "id" | "name">;
  /** Adds it to this cycle of the Space. */
  cycle?: Pick<Cycle, "id" | "name">;
  labels: readonly Label[];
  templates?: readonly SpaceItemTemplate[];
  agentsEnabled: boolean;
  filtering?: SpaceFiltersController;
  /** Says so when it worked, for a page that doesn't show all items. */
  confirms?: boolean;
}) {
  const { list, cycle, templates = [] } = props;
  const { space } = props.entry;
  const place = list?.name ?? cycle?.name ?? space.name;
  const todayKey = useTodayDateKey();
  const { filtering, confirms } = props;
  const addItem = useAddItem(props.entry, { filtering, confirms });
  const runTemplate = useRunItemTemplate();
  const [text, setText] = useState("");
  const [pickedListId, setPickedListId] = useState<string>("");
  const submittingRef = useRef(false);
  const runningTemplateRef = useRef(false);
  const openLists = (props.entry.lists ?? []).filter((entry) => entry.archivedAt === null);
  const defaultListId = openLists[0]?.id ?? "";
  const validPickedListId = openLists.some((entry) => entry.id === pickedListId)
    ? pickedListId
    : defaultListId;
  const resolvedListId = list?.id ?? (validPickedListId || undefined);
  const typed = text.trim();
  const parsed = parseQuickCapture(typed, todayKey, [], props.labels, {
    allowAgent: props.agentsEnabled,
    defaultSpaceId: space.id,
  });
  const parsedForTemplate =
    templates.length > 0
      ? parseQuickCapture(typed, todayKey, [], props.labels, {
          allowAgent: props.agentsEnabled,
          defaultSpaceId: space.id,
          allowEmptyTitle: true,
        })
      : parsed;

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!typed || submittingRef.current || addItem.isPending) return;
    submittingRef.current = true;
    setText("");
    addItem.mutate(
      {
        ...capturedFields(parsed),
        ...(resolvedListId ? { listId: resolvedListId } : {}),
        cycleId: cycle?.id,
      },
      {
        onError: () => setText((now) => now || typed),
        onSettled: () => {
          submittingRef.current = false;
        },
      },
    );
  }

  return (
    <form onSubmit={submit} className="flex flex-wrap gap-2">
      <input
        dir="auto"
        aria-label={`Add item to ${place}`}
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={`Add item to ${place}… (try !high, #label or due:fri)`}
        className="min-w-44 flex-1 rounded-md border border-border-subtle bg-surface-card px-3 py-2 text-sm text-ink-primary placeholder:text-ink-muted focus-visible:outline-hidden focus-visible:border-accent focus-visible:ring-2 focus-visible:ring-accent/40"
      />
      {!list && openLists.length > 1 && (
        <ActionPicker
          label="List for new item"
          placeholder="List…"
          searchPlaceholder="Filter lists…"
          variant="form"
          align="right"
          value={validPickedListId}
          options={openLists.map((entry) => ({
            value: entry.id,
            label: entry.name,
            color: entry.color,
          }))}
          onSelect={setPickedListId}
        />
      )}
      {templates.length > 0 && (
        <ActionPicker
          label="Create from template"
          placeholder="From template…"
          searchPlaceholder="Filter templates…"
          variant="form"
          align="right"
          disabled={runTemplate.isPending}
          options={templates.map((template) => ({
            value: template.id,
            label:
              template.subtasks.length > 0
                ? `${template.name} (${template.subtasks.length})`
                : template.name,
          }))}
          onSelect={(templateId) => {
            if (runningTemplateRef.current || runTemplate.isPending) return;
            runningTemplateRef.current = true;
            runTemplate.mutate(
              {
                spaceId: space.id,
                templateId,
                ...(resolvedListId ? { listId: resolvedListId } : {}),
                ...(cycle ? { cycleId: cycle.id } : {}),
                ...(typed ? capturedTemplateOverrides(parsedForTemplate) : {}),
              },
              {
                onSuccess: () => setText(""),
                onSettled: () => {
                  runningTemplateRef.current = false;
                },
              },
            );
          }}
        />
      )}
      <button
        type="submit"
        disabled={!typed || addItem.isPending}
        className="rounded-md bg-accent px-4 py-2 text-sm font-medium text-white hover:bg-accent-hover focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50 forced-colors:border forced-colors:border-[ButtonBorder]"
      >
        Add item
      </button>
      {(parsed.hasMetadata || parsed.warnings.length > 0) && (
        <div className="flex w-full flex-wrap gap-1.5">
          <CaptureDetails parsed={parsed} />
        </div>
      )}
    </form>
  );
}

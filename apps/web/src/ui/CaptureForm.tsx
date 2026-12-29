import type { BootstrapPayload, CreateItemInput, Item } from "@b4work/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type Ref, useRef, useState } from "react";
import { api } from "../lib/api.ts";
import { createClientBatchId } from "../lib/batchId.ts";
import { useQuickCapture } from "../lib/quickCapture.ts";
import type { ParsedQuickCapture } from "../lib/quickParse.ts";
import { invalidateWorkspaceItemQueries } from "../lib/useItemMutations.ts";
import { useOfferUndo } from "../lib/useUndoableChange.ts";
import { CaptureDetails } from "./CaptureDetails.tsx";

/** Adds an item from a line such as "Order tiles #home !high due:fri". */
export function CaptureForm(props: {
  bootstrap: Pick<BootstrapPayload, "modules" | "spaces" | "labels">;
  label: string;
  placeholder: string;
  submitLabel: string;
  inputRef?: Ref<HTMLInputElement>;
  /** Target calendar day when capturing on a specific day, used when a clock time is typed alone. */
  defaultDateKey?: string;
  /** The new item, from what was understood of the line. */
  toItem: (parsed: ParsedQuickCapture) => CreateItemInput;
  /** Says where it went, such as "to Garden", when that isn't the list that the form belongs to. */
  describeOtherPlace: (item: Item) => string | null;
}) {
  const queryClient = useQueryClient();
  const offerUndo = useOfferUndo();
  const readCapture = useQuickCapture(props.bootstrap);
  const [text, setText] = useState("");
  const submittingRef = useRef(false);
  const typed = text.trim();
  const parsed = readCapture(typed, undefined, props.defaultDateKey);

  const add = useMutation({
    mutationFn: (vars: { typed: string; item: CreateItemInput; batchId: string }) =>
      api.createItem(vars.item, { batchId: vars.batchId }),
    onSuccess: ({ item }, { batchId }) => {
      invalidateWorkspaceItemQueries(queryClient);
      const place = props.describeOtherPlace(item);
      if (place) offerUndo(`Added "${item.title}" ${place}`, batchId);
    },
    // Gives the text back, unless there is something new already
    onError: (_err, vars) => setText((now) => now || vars.typed),
    onSettled: () => {
      submittingRef.current = false;
    },
  });

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (!typed || submittingRef.current || add.isPending) return;
        submittingRef.current = true;
        setText("");
        add.mutate({ typed, item: props.toItem(parsed), batchId: createClientBatchId() });
      }}
      className="flex flex-wrap gap-2"
    >
      <input
        ref={props.inputRef}
        dir="auto"
        aria-label={props.label}
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={props.placeholder}
        className="min-w-44 flex-1 rounded-md border border-border-subtle bg-surface-card px-3 py-2 text-sm text-ink-primary placeholder:text-ink-muted focus-visible:outline-hidden focus-visible:border-accent focus-visible:ring-2 focus-visible:ring-accent/40"
      />
      <button
        type="submit"
        disabled={!typed || add.isPending}
        className="rounded-md bg-accent px-4 py-2 text-sm font-medium text-white hover:bg-accent-hover focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50 forced-colors:border forced-colors:border-[ButtonBorder]"
      >
        {props.submitLabel}
      </button>
      {(parsed.hasMetadata || parsed.warnings.length > 0) && (
        <div className="flex w-full flex-wrap gap-1.5">
          <CaptureDetails parsed={parsed} />
        </div>
      )}
    </form>
  );
}

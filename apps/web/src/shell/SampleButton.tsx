import type { BootstrapPayload, RemoveSampleResult } from "@b4work/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { api } from "../lib/api.ts";
import { useToast } from "../lib/toast.tsx";
import { useSafeUndo } from "../lib/useItemMutations.ts";
import { SECONDARY_BUTTON } from "../ui/buttonStyles.ts";

const MAX_SHOWN_KEPT = 3;

function describeRemovedSample(result: Pick<RemoveSampleResult, "keptSpaceName" | "kept">): string {
  const { keptSpaceName, kept } = result;
  if (kept.length > 0) {
    const shown = kept.slice(0, MAX_SHOWN_KEPT).map((entry) => entry.title);
    const extra = kept.length - shown.length;
    const names = extra > 0 ? `${shown.join(", ")}, and ${extra} more` : shown.join(", ");
    const lead =
      kept.length === 1 ? "1 that you changed stays" : `${kept.length} that you changed stay`;
    return `Removed the examples. ${lead}: ${names}`;
  }
  if (keptSpaceName) {
    return `Removed the examples. ${keptSpaceName} stays, because you added something to it.`;
  }
  return "Removed the sample project";
}

/** Adds the sample project, or removes it while there is one. */
export function SampleButton(props: {
  sample: BootstrapPayload["sample"];
  /** The Space went away too. */
  onSpaceRemoved?: () => void;
}) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  const safeUndo = useSafeUndo();

  const add = useMutation({
    mutationFn: api.addSample,
    onSuccess: async ({ spaceSlug }) => {
      // It has something for every part of the app
      await queryClient.invalidateQueries();
      toast.push({
        tone: "success",
        message: "Added the sample project",
        actionLabel: "Open it",
        onAction: () => void navigate({ to: "/s/$slug", params: { slug: spaceSlug } }),
      });
    },
  });
  const remove = useMutation({
    mutationFn: api.removeSample,
    onSuccess: async (result) => {
      if (result.keptSpaceName === null) props.onSpaceRemoved?.();
      await queryClient.invalidateQueries();
      toast.push({
        tone: "success",
        message: describeRemovedSample(result),
        actionLabel: "Undo",
        onAction: () => safeUndo.undoBatch(result.batchId),
      });
    },
  });

  return props.sample ? (
    <button
      type="button"
      disabled={remove.isPending}
      onClick={() => remove.mutate()}
      className={SECONDARY_BUTTON}
    >
      Remove the sample project
    </button>
  ) : (
    <button
      type="button"
      disabled={add.isPending}
      onClick={() => add.mutate()}
      className={SECONDARY_BUTTON}
    >
      Add a sample project
    </button>
  );
}

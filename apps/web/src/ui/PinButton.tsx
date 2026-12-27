import type { PinnedEntry } from "@b4work/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Pin } from "lucide-react";
import { api } from "../lib/api.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { pushToast } from "../lib/toast.tsx";
import { TOOL_BUTTON } from "./buttonStyles.ts";

const NAMES = { item: "item", page: "page", smart_view: "view" } as const;

/** Keeps an item, a page or a view in the sidebar, or takes it out again. */
export function PinButton(props: {
  entityType: PinnedEntry["entityType"];
  id: string;
  pins: readonly PinnedEntry[] | undefined;
}) {
  const { entityType, id, pins = [] } = props;
  const isPinned = pins.some((pin) => pin.entityType === entityType && pin.id === id);
  const queryClient = useQueryClient();
  const toggle = useMutation({
    mutationFn: () => api.togglePin({ entityType, id }),
    onSuccess: ({ pinned }) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix });
      const name = NAMES[entityType];
      pushToast({
        tone: "success",
        topic: "pin",
        message: pinned
          ? `The ${name} is in the sidebar now`
          : `Took the ${name} out of the sidebar`,
      });
    },
  });
  return (
    <button
      type="button"
      aria-pressed={isPinned}
      aria-label="Keep in the sidebar"
      title={isPinned ? "Take out of the sidebar" : "Keep in the sidebar"}
      disabled={toggle.isPending}
      onClick={() => toggle.mutate()}
      className={TOOL_BUTTON}
    >
      <Pin className={`h-4 w-4 ${isPinned ? "fill-current" : ""}`} />
    </button>
  );
}

import type { BootstrapPayload } from "@b4work/contracts";
import { useMemo } from "react";

/** Finds what items name by its id, for a list with items of several Spaces. */
export function useWorkspaceIndex({ labels, spaces }: Pick<BootstrapPayload, "labels" | "spaces">) {
  return useMemo(() => {
    const canceled = spaces.flatMap(({ statuses }) =>
      statuses.filter(({ group }) => group === "canceled"),
    );
    return {
      labelById: new Map(labels.map((label) => [label.id, label])),
      spaceById: new Map(spaces.map((entry) => [entry.space.id, entry])),
      canceledStatusIds: new Set(canceled.map(({ id }) => id)),
    };
  }, [labels, spaces]);
}

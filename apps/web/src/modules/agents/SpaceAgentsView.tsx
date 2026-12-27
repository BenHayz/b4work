import { useQuery } from "@tanstack/react-query";
import { api } from "../../lib/api.ts";
import { useTodayDateKey } from "../../lib/date.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import type { SpaceViewProps } from "../types.ts";
import { AgentWork } from "./AgentWork.tsx";

/** The part of the Agents page that belongs to one Space. */
export default function SpaceAgentsView(props: SpaceViewProps) {
  const todayKey = useTodayDateKey();
  const { data: bootstrap } = useQuery({
    queryKey: queryKeys.bootstrap(todayKey),
    queryFn: () => api.getBootstrap(todayKey),
  });
  if (!bootstrap) return null;
  return (
    <div className="space-y-6">
      <AgentWork
        bootstrap={bootstrap}
        spaceId={props.space.space.id}
        onOpenItem={props.onOpenItem}
      />
    </div>
  );
}

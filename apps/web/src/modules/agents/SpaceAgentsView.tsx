import { agentAccessLevel } from "@b4work/contracts/agents";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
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
  const agentsMod = props.space.modules.find((mod) => mod.manifest.id === "agents");
  const isAskFirst = agentsMod !== undefined && agentAccessLevel(agentsMod) === "ask";
  return (
    <div className="space-y-6">
      {isAskFirst && (
        <p className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border-subtle bg-surface-card px-3.5 py-2.5 text-xs text-ink-secondary">
          <span>Agents can read this Space. Changes wait for your approval.</span>
          <Link
            to="/s/$slug/settings/$section"
            params={{ slug: props.space.space.slug, section: "modules" }}
            className="text-link hover:underline"
          >
            Change
          </Link>
        </p>
      )}
      <AgentWork
        bootstrap={bootstrap}
        spaceId={props.space.space.id}
        onOpenItem={props.onOpenItem}
      />
    </div>
  );
}

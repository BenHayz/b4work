import { Link } from "@tanstack/react-router";
import { useBulkChanges } from "../../history/BulkChanges.tsx";
import { SettingsCard } from "../../settings/SettingsCard.tsx";
import { SECONDARY_BUTTON } from "../../ui/buttonStyles.ts";
import type { ModuleRouteProps } from "../types.ts";
import { AgentConnections } from "./AgentConnections.tsx";
import { AgentWork } from "./AgentWork.tsx";
import { NotificationsHint } from "./NotificationsHint.tsx";
import { useApprovals } from "./useApprovals.ts";

export default function AgentsView(props: ModuleRouteProps) {
  const { isLoaded, waiting, earlier } = useApprovals();
  const changes = useBulkChanges({ actorType: "agent" });
  /** No agent has done anything yet, as far as this page can tell. */
  const isUnused =
    isLoaded && waiting.length + earlier.length === 0 && changes.data?.batches.length === 0;

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-ink-primary">Agents</h1>
          <p className="mt-1 text-sm text-ink-secondary">
            Answer what your AI agents ask, approve what they want to do, and undo what they did.
          </p>
        </div>
        {!isUnused && (
          <Link
            to="/settings/$section"
            params={{ section: "connections" }}
            className={SECONDARY_BUTTON}
          >
            Connect an agent
          </Link>
        )}
      </div>

      {isUnused && (
        <SettingsCard
          title="Connect an agent"
          description="It can then read your work, take items, ask you what it needs to know, and report back. Before deleting anything or making big changes it asks you first, and you can undo everything it did."
        >
          <AgentConnections />
        </SettingsCard>
      )}
      {!isUnused && <NotificationsHint />}
      <AgentWork bootstrap={props.bootstrap} hideEmpty={isUnused} onOpenItem={props.onOpenItem} />
    </div>
  );
}

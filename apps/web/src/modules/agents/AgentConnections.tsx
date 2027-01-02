import type { AgentConnection, AgentServer } from "@b4work/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check } from "lucide-react";
import { useState } from "react";
import { api } from "../../lib/api.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { useCopyText } from "../../lib/useCopyText.ts";
import { PRIMARY_BUTTON, QUIET_BUTTON, SECONDARY_BUTTON } from "../../ui/buttonStyles.ts";
import { LoadError } from "../../ui/LoadError.tsx";

/** The AI agents on this computer, each with a button that lets it work in B4Work. */
export function AgentConnections(
  props: {
    /** When Agents is off, only show agents that are still connected so they can be disconnected. */
    disconnectOnly?: boolean;
  } = {},
) {
  const { disconnectOnly = false } = props;
  const queryClient = useQueryClient();
  const { data, error, refetch } = useQuery({
    queryKey: queryKeys.agentConnections(),
    queryFn: () => api.getAgentConnections(),
  });
  const [changedIds, setChangedIds] = useState<string[]>([]);
  const [confirming, setConfirming] = useState<{ agentId: string; connect: boolean } | null>(null);
  const change = useMutation({
    mutationFn: ({
      agent,
      connect,
      replace,
    }: {
      agent: AgentConnection;
      connect: boolean;
      replace?: boolean;
    }) =>
      connect
        ? api.connectAgent(agent.id, { replace })
        : api.disconnectAgent(agent.id, { replace }),
    onSuccess: ({ agent }) => {
      setConfirming((current) => (current?.agentId === agent.id ? null : current));
      setChangedIds((ids) => [...ids, agent.id]);
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.agentConnections() }),
    meta: { showsOwnError: true },
  });

  if (error) return <LoadError message="Could not look for agents." onRetry={() => refetch()} />;
  if (!data) return null;
  const isHere = (agent: AgentConnection) => agent.isInstalled || agent.status !== "none";
  const agents = disconnectOnly
    ? data.agents.filter((agent) => agent.status !== "none" || changedIds.includes(agent.id))
    : data.agents.filter(isHere);
  if (disconnectOnly && agents.length === 0) return null;
  const others = data.agents.filter((agent) => !isHere(agent)).map((agent) => agent.name);
  const failedId = change.error && change.variables?.agent.id;

  function requestChange(agent: AgentConnection, connect: boolean) {
    if (agent.status === "other") {
      setConfirming({ agentId: agent.id, connect });
      return;
    }
    setConfirming(null);
    change.mutate({ agent, connect });
  }

  return (
    <div className="space-y-3">
      {!disconnectOnly && (
        <p className="text-xs text-ink-secondary">
          What a connected agent reads goes to the company behind that agent.
        </p>
      )}
      {!disconnectOnly && agents.length === 0 && (
        <p className="text-xs text-ink-secondary">
          B4Work didn't find an agent on this computer. It looks for {formatList(others, "and")}.
        </p>
      )}
      {agents.length > 0 && (
        <ul className="divide-y divide-border-subtle rounded-md border border-border-subtle">
          {agents.map((agent) => {
            const pending = confirming?.agentId === agent.id ? confirming : null;
            return (
              <li key={agent.id} className="space-y-2 px-3 py-2.5">
                <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                  <div className="min-w-0 flex-1 basis-40">
                    <p className="text-sm text-ink-primary">{agent.name}</p>
                    {agent.id === failedId ? (
                      <p role="alert" className="text-xs text-danger wrap-anywhere">
                        {change.error?.message}
                      </p>
                    ) : (
                      <output className="block text-xs text-ink-secondary wrap-anywhere">
                        {describe(agent, changedIds.includes(agent.id))}
                      </output>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    {agent.status === "connected" && (
                      <span className="flex items-center gap-1 text-xs text-success">
                        <Check className="h-3.5 w-3.5" />
                        Connected
                      </span>
                    )}
                    {agent.status !== "none" && (
                      <button
                        type="button"
                        aria-label={`Disconnect ${agent.name}`}
                        disabled={change.isPending}
                        onClick={() => requestChange(agent, false)}
                        className={QUIET_BUTTON}
                      >
                        Disconnect
                      </button>
                    )}
                    {!disconnectOnly && agent.status !== "connected" && (
                      <button
                        type="button"
                        aria-label={`Connect ${agent.name}`}
                        disabled={change.isPending}
                        onClick={() => requestChange(agent, true)}
                        className={PRIMARY_BUTTON}
                      >
                        Connect
                      </button>
                    )}
                  </div>
                </div>
                {pending && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border-subtle bg-surface-subtle px-2.5 py-2 text-xs">
                    <p className="min-w-0 flex-1 basis-48 text-ink-primary wrap-anywhere">
                      {agent.otherDataDir
                        ? `${agent.name}: connected to the B4Work in ${agent.otherDataDir}. `
                        : `${agent.name}: connected to another B4Work. `}
                      {pending.connect ? "Use this one instead?" : "Disconnect anyway?"}
                    </p>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={change.isPending}
                        onClick={() => setConfirming(null)}
                        className={QUIET_BUTTON}
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        disabled={change.isPending}
                        onClick={() =>
                          change.mutate({ agent, connect: pending.connect, replace: true })
                        }
                        className={SECONDARY_BUTTON}
                      >
                        {pending.connect ? "Use this B4Work" : "Disconnect anyway"}
                      </button>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {!disconnectOnly && (
        <p className="text-xs text-ink-secondary">
          Connected agents include ready-made commands (Daily briefing, Sort Intake, Plan a cycle,
          Weekly review, Work on an item, and Set up B4Work), and let you attach the briefing, a
          Space, an item, or a page to a chat.
        </p>
      )}
      {!disconnectOnly && (
        <OtherAgents server={data.server} known={agents.length > 0 ? others : []} />
      )}
    </div>
  );
}

function describe(agent: AgentConnection, isChanged: boolean): string | null {
  if (agent.status === "outdated") return "Connected to an older B4Work.";
  if (agent.status === "other") {
    return agent.otherDataDir
      ? `Connected to another B4Work (in ${agent.otherDataDir}).`
      : "Connected to another B4Work.";
  }
  if (!isChanged) return null;
  return agent.status === "connected"
    ? `After restarting ${agent.name}, ask for example: What needs me in B4Work? You can also pick a ready-made command such as Daily briefing or Weekly review.`
    : `After restarting ${agent.name}, B4Work won't be available there anymore.`;
}

function OtherAgents(props: { server: AgentServer; known: string[] }) {
  const copy = useCopyText();
  const settings = JSON.stringify({ mcpServers: { b4work: props.server } }, null, 2);
  return (
    <details className="text-xs text-ink-secondary">
      <summary className="cursor-pointer">Connect another agent</summary>
      <div className="mt-2 space-y-2">
        <p>
          Every agent that can use MCP servers can work in B4Work. Add this to its list of servers:
        </p>
        <pre className="overflow-x-auto rounded-md border border-border-subtle bg-surface-base p-3 font-mono text-ink-primary">
          {settings}
        </pre>
        <button
          type="button"
          onClick={() => void copy(settings, "the settings")}
          className={SECONDARY_BUTTON}
        >
          Copy
        </button>
        {props.known.length > 0 && (
          <p>
            For {formatList(props.known, "or")} there will be a button above, once set up on this
            computer.
          </p>
        )}
      </div>
    </details>
  );
}

/** "Cursor, Codex and Claude Code" */
function formatList(names: string[], word: "and" | "or"): string {
  if (names.length < 2) return names.join("");
  return `${names.slice(0, -1).join(", ")} ${word} ${names.at(-1)}`;
}

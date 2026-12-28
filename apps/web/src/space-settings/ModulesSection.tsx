import { type AgentAccessLevel, agentAccessLevel } from "@b4work/contracts/agents";
import { Link } from "@tanstack/react-router";
import { api } from "../lib/api.ts";
import { useUndoableChange } from "../lib/useUndoableChange.ts";
import { getWebModule } from "../modules/registry.ts";
import { SettingsCard } from "../settings/SettingsCard.tsx";
import { SegmentedControl } from "../ui/SegmentedControl.tsx";
import { Switch } from "../ui/Switch.tsx";
import type { SectionProps } from "./sections.ts";

const SPACE_AGENT_OPTIONS: ReadonlyArray<{ value: AgentAccessLevel; label: string }> = [
  { value: "change", label: "Change things" },
  { value: "ask", label: "Look, and ask before changing" },
  { value: "none", label: "Nothing" },
];

const SPACE_AGENTS_DESCRIPTION =
  "Nothing: agents can't read or change this Space. Look, and ask before changing: they can read, comment, and ask, while changes wait for approval. Change things: they can read and change items here (with Undo).";

/** What a Space can do. */
export function ModulesSection({ entry: { space, modules } }: SectionProps) {
  const change = useUndoableChange();
  return (
    <SettingsCard
      title="Modules"
      description="Turn on what this Space needs. Turning a module off hides it here and keeps what is in it."
    >
      <ul className="divide-y divide-border-subtle rounded-md border border-border-subtle">
        {modules
          .filter(({ manifest }) => manifest.scope === "both")
          .map((mod) => {
            const { manifest, globalMode, effectiveEnabled } = mod;
            const { icon: Icon } = getWebModule(manifest.id);
            const isOffEverywhere = globalMode === "disabled";
            const agentLevel = manifest.id === "agents" ? agentAccessLevel(mod) : "none";
            return (
              <li
                key={manifest.id}
                className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-3.5 py-3"
              >
                <div className="flex min-w-0 flex-1 basis-56 items-start gap-3">
                  <Icon
                    className={`mt-0.5 h-4 w-4 shrink-0 ${
                      effectiveEnabled ? "text-accent" : "text-ink-muted"
                    }`}
                  />
                  <div className="min-w-0">
                    <div className="text-sm font-medium text-ink-primary">{manifest.name}</div>
                    <p className="mt-0.5 text-xs leading-relaxed text-ink-secondary">
                      {manifest.id === "agents"
                        ? SPACE_AGENTS_DESCRIPTION
                        : manifest.shortDescription}
                      {isOffEverywhere && (
                        <>
                          {" "}
                          <Link to="/settings/modules" className="text-link hover:underline">
                            Off in all Spaces
                          </Link>
                        </>
                      )}
                    </p>
                  </div>
                </div>
                {manifest.id === "agents" ? (
                  <SegmentedControl
                    label={`${manifest.name} in ${space.name}`}
                    value={agentLevel}
                    disabled={isOffEverywhere}
                    options={SPACE_AGENT_OPTIONS}
                    onChange={(next) =>
                      change.mutate({
                        topic: `module:${space.id}:agents`,
                        run: async (options) => {
                          if (next === "none") {
                            await api.setModule(
                              "agents",
                              { spaceId: space.id, enabled: false },
                              options,
                            );
                            return `Turned off Agents in “${space.name}”`;
                          }
                          await api.setModule(
                            "agents",
                            { spaceId: space.id, enabled: true, settings: { access: next } },
                            options,
                          );
                          return next === "ask"
                            ? `Set Agents in “${space.name}” to “Look, and ask before changing”`
                            : `Set Agents in “${space.name}” to “Change things”`;
                        },
                      })
                    }
                  />
                ) : (
                  <Switch
                    checked={effectiveEnabled}
                    disabled={isOffEverywhere}
                    label={`${manifest.name} in ${space.name}`}
                    onChange={(enabled) =>
                      change.mutate({
                        topic: `module:${space.id}:${manifest.id}`,
                        run: async (options) => {
                          await api.setModule(manifest.id, { spaceId: space.id, enabled }, options);
                          return `Turned ${enabled ? "on" : "off"} ${manifest.name} in “${space.name}”`;
                        },
                      })
                    }
                  />
                )}
              </li>
            );
          })}
      </ul>
    </SettingsCard>
  );
}

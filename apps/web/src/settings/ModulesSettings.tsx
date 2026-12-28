import type { BootstrapPayload, GlobalModuleMode, PresetId } from "@b4work/contracts";
import { readAgentAccessSetting } from "@b4work/contracts/agents";
import { useState } from "react";
import { api } from "../lib/api.ts";
import { useUndoableChange } from "../lib/useUndoableChange.ts";
import { getWebModule } from "../modules/registry.ts";
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { SegmentedControl } from "../ui/SegmentedControl.tsx";
import { Switch } from "../ui/Switch.tsx";
import { SettingsCard } from "./SettingsCard.tsx";

const MODE_LABELS: Record<GlobalModuleMode, string> = {
  enabled: "On",
  per_space: "Per Space",
  disabled: "Off",
};

type GlobalAgentChoice = "change" | "ask" | "per_space" | "none";

const AGENT_CHOICE_OPTIONS: ReadonlyArray<{ value: GlobalAgentChoice; label: string }> = [
  { value: "change", label: "Change things" },
  { value: "ask", label: "Look, and ask before changing" },
  { value: "per_space", label: "Per Space" },
  { value: "none", label: "Nothing" },
];

const AGENTS_DESCRIPTION =
  "AI agents such as Claude Code and Codex can work on your items. Change things: read and change work (with Undo). Look, and ask before changing: read, comment, and ask, while changes wait for approval. Per Space: only chosen Spaces, and nothing outside of Spaces (such as Intake or the daily log). Nothing: connected agents can't read or change anything. To restrict only one Space, keep Agents on here and change that Space's settings.";

const describeMode: Record<GlobalModuleMode, (module: string) => string> = {
  enabled: (module) => `Turned on ${module}`,
  per_space: (module) => `Set ${module} to “Per Space”`,
  disabled: (module) => `Turned off ${module}`,
};

export function ModulesSettings(props: { bootstrap: BootstrapPayload }) {
  const [pendingPreset, setPendingPreset] = useState<PresetId | null>(null);
  const change = useUndoableChange();

  return (
    <>
      <SettingsCard
        title="Modules"
        description={
          <>
            Turn on only what you want. Turning a module off hides it and keeps what is in it. With{" "}
            <strong>Per Space</strong>, each Space has its own switch, such as Habits only in
            Health.
          </>
        }
      >
        <ul className="divide-y divide-border-subtle rounded-md border border-border-subtle">
          {props.bootstrap.modules.map(({ manifest, globalMode, settings }) => {
            const Icon = getWebModule(manifest.id).icon;
            const setMode = (next: GlobalModuleMode) =>
              change.mutate({
                topic: `module:${manifest.id}`,
                run: async (options) => {
                  await api.setModule(manifest.id, { globalMode: next }, options);
                  return describeMode[next](manifest.name);
                },
              });
            const agentChoice: GlobalAgentChoice =
              globalMode === "disabled"
                ? "none"
                : globalMode === "per_space"
                  ? "per_space"
                  : (readAgentAccessSetting(settings) ?? "change");
            const setAgentChoice = (next: GlobalAgentChoice) =>
              change.mutate({
                topic: "module:agents",
                run: async (options) => {
                  if (next === "none") {
                    await api.setModule("agents", { globalMode: "disabled" }, options);
                    return "Turned off Agents";
                  }
                  if (next === "per_space") {
                    await api.setModule("agents", { globalMode: "per_space" }, options);
                    return "Set Agents to “Per Space”";
                  }
                  await api.setModule(
                    "agents",
                    { globalMode: "enabled", settings: { access: next } },
                    options,
                  );
                  return next === "ask"
                    ? "Set Agents to “Look, and ask before changing”"
                    : "Set Agents to “Change things”";
                },
              });
            return (
              <li
                key={manifest.id}
                className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-3.5 py-3"
              >
                <div className="flex min-w-0 flex-1 basis-56 items-start gap-3">
                  <Icon
                    className={`mt-0.5 h-4 w-4 shrink-0 ${
                      globalMode === "disabled" ? "text-ink-muted" : "text-accent"
                    }`}
                  />
                  <div className="min-w-0">
                    <div className="text-sm font-medium text-ink-primary">{manifest.name}</div>
                    <p className="mt-0.5 text-xs leading-relaxed text-ink-secondary">
                      {manifest.id === "agents" ? AGENTS_DESCRIPTION : manifest.shortDescription}
                    </p>
                  </div>
                </div>
                {manifest.id === "agents" ? (
                  <SegmentedControl
                    label={manifest.name}
                    value={agentChoice}
                    onChange={setAgentChoice}
                    options={AGENT_CHOICE_OPTIONS}
                  />
                ) : manifest.scope === "global" ? (
                  <Switch
                    checked={globalMode === "enabled"}
                    label={manifest.name}
                    onChange={(on) => setMode(on ? "enabled" : "disabled")}
                  />
                ) : (
                  <SegmentedControl
                    label={manifest.name}
                    value={globalMode}
                    onChange={setMode}
                    options={(["enabled", "per_space", "disabled"] as const).map((mode) => ({
                      value: mode,
                      label: MODE_LABELS[mode],
                    }))}
                  />
                )}
              </li>
            );
          })}
        </ul>
      </SettingsCard>

      <SettingsCard
        title="Start over with a set of modules"
        description="Each of these turns some modules on and the others off. Nothing you made is deleted."
      >
        <ul className="grid gap-3 sm:grid-cols-2">
          {props.bootstrap.presets.map((preset) => {
            const confirming = pendingPreset === preset.id;
            return (
              <li
                key={preset.id}
                className={`flex flex-col justify-between gap-3 rounded-md border p-3.5 ${
                  confirming ? "border-accent" : "border-border-subtle"
                }`}
              >
                <div>
                  <h3 className="text-sm font-medium text-ink-primary">{preset.name}</h3>
                  <p className="mt-1 text-xs leading-relaxed text-ink-secondary">
                    {preset.description}
                  </p>
                </div>
                {confirming ? (
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={change.isPending}
                      onClick={() =>
                        change.mutate({
                          run: async (options) => {
                            await api.applyPreset(preset.id, options);
                            setPendingPreset(null);
                            return `Now using “${preset.name}”`;
                          },
                        })
                      }
                      className={PRIMARY_BUTTON}
                    >
                      Change my modules
                    </button>
                    <button
                      type="button"
                      onClick={() => setPendingPreset(null)}
                      className={SECONDARY_BUTTON}
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <div>
                    <button
                      type="button"
                      aria-label={`Use ${preset.name}`}
                      onClick={() => setPendingPreset(preset.id)}
                      className={SECONDARY_BUTTON}
                    >
                      Use this
                    </button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </SettingsCard>
    </>
  );
}

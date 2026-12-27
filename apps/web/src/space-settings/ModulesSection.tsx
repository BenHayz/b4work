import { Link } from "@tanstack/react-router";
import { api } from "../lib/api.ts";
import { useUndoableChange } from "../lib/useUndoableChange.ts";
import { getWebModule } from "../modules/registry.ts";
import { SettingsCard } from "../settings/SettingsCard.tsx";
import { Switch } from "../ui/Switch.tsx";
import type { SectionProps } from "./sections.ts";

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
          .map(({ manifest, globalMode, effectiveEnabled }) => {
            const { icon: Icon } = getWebModule(manifest.id);
            const isOffEverywhere = globalMode === "disabled";
            return (
              <li key={manifest.id} className="flex items-center justify-between gap-4 px-3.5 py-3">
                <div className="flex min-w-0 items-start gap-3">
                  <Icon
                    className={`mt-0.5 h-4 w-4 shrink-0 ${
                      effectiveEnabled ? "text-accent" : "text-ink-muted"
                    }`}
                  />
                  <div className="min-w-0">
                    <div className="text-sm font-medium text-ink-primary">{manifest.name}</div>
                    <p className="mt-0.5 text-xs leading-relaxed text-ink-secondary">
                      {manifest.shortDescription}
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
              </li>
            );
          })}
      </ul>
    </SettingsCard>
  );
}

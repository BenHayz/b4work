import type { EffectiveModuleState, ModuleId } from "@b4work/contracts";

interface WithModules {
  modules: readonly EffectiveModuleState[];
}

/** Whether a module is on in a Space, or for the whole app and not only in some Spaces. */
export function isModuleOn({ modules }: WithModules, id: ModuleId): boolean {
  return modules.some(({ manifest, effectiveEnabled }) => manifest.id === id && effectiveEnabled);
}

/** Whether a module is on for the whole app, or in at least one Space. */
export function isModuleOnAnywhere(
  bootstrap: WithModules & { spaces: readonly WithModules[] },
  id: ModuleId,
): boolean {
  return [bootstrap, ...bootstrap.spaces].some((place) => isModuleOn(place, id));
}

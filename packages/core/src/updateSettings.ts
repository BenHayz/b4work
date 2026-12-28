import {
  DEFAULT_UPDATE_SETTINGS,
  normalizeGithubRepo,
  type UpdateCheckState,
  type UpdateSettings,
  type UpdateSettingsPatch,
} from "@b4work/contracts";
import { readAppState, writeAppState } from "./appState.ts";
import type { B4WorkCore } from "./b4work.ts";
import type { CoreContext, MutationOptions } from "./context.ts";
import { B4WorkError } from "./errors.ts";

/** Where local update settings and the last check result live in `app_state`. Excluded from exports. */
export const UPDATE_SETTINGS_KEY = "update_settings";
export const UPDATE_CACHE_KEY = "update_cache";

export interface UpdateCheckCache {
  state: Exclude<UpdateCheckState, "idle">;
  currentVersion: string;
  repository: string;
  checkedAt: string;
  latestVersion: string | null;
  tag: string | null;
  releaseUrl: string | null;
  publishedAt: string | null;
  notesMd: string | null;
  installCommand: string | null;
  message: string | null;
}

export function getUpdateSettings(ctx: Pick<CoreContext, "conn">): UpdateSettings {
  const stored = readAppState<Partial<UpdateSettings>>(ctx, UPDATE_SETTINGS_KEY);
  return {
    autoCheck: stored?.autoCheck === true,
    repository:
      typeof stored?.repository === "string" ? normalizeGithubRepo(stored.repository) : null,
  };
}

export function setUpdateAutoCheck(ctx: CoreContext, autoCheck: boolean): UpdateSettings {
  const current = getUpdateSettings(ctx);
  if (current.autoCheck === autoCheck) return current;
  const next: UpdateSettings = {
    ...DEFAULT_UPDATE_SETTINGS,
    ...current,
    autoCheck,
  };
  writeAppState(ctx, UPDATE_SETTINGS_KEY, next);
  return next;
}

export function updateUpdateSettings(
  core: B4WorkCore,
  patch: UpdateSettingsPatch,
  options: MutationOptions = {},
): UpdateSettings {
  if (options.actor && options.actor.type !== "user") {
    throw new B4WorkError("FORBIDDEN", "Only a human user may change update settings");
  }
  return core.runInTransaction(() => {
    const current = getUpdateSettings(core);
    let repository = current.repository;
    if (patch.repository !== undefined) {
      if (patch.repository === null || patch.repository.trim() === "") {
        repository = null;
      } else {
        const normalized = normalizeGithubRepo(patch.repository);
        if (!normalized) {
          throw new B4WorkError(
            "VALIDATION",
            "Use a GitHub repository such as owner/repo (or leave it empty)",
          );
        }
        repository = normalized;
      }
    }
    const next: UpdateSettings = {
      ...DEFAULT_UPDATE_SETTINGS,
      autoCheck: patch.autoCheck ?? current.autoCheck,
      repository,
    };
    core.setAppStateJson(UPDATE_SETTINGS_KEY, next);
    if (next.repository !== current.repository) {
      core.conn.db.prepare("DELETE FROM app_state WHERE key = ?").run(UPDATE_CACHE_KEY);
    }
    return next;
  });
}

export function getUpdateCache(ctx: Pick<CoreContext, "conn">): UpdateCheckCache | null {
  const raw = readAppState<Partial<UpdateCheckCache>>(ctx, UPDATE_CACHE_KEY);
  if (
    !raw ||
    typeof raw.state !== "string" ||
    typeof raw.currentVersion !== "string" ||
    typeof raw.repository !== "string" ||
    typeof raw.checkedAt !== "string"
  ) {
    return null;
  }
  return {
    state: raw.state as UpdateCheckCache["state"],
    currentVersion: raw.currentVersion,
    repository: raw.repository,
    checkedAt: raw.checkedAt,
    latestVersion: typeof raw.latestVersion === "string" ? raw.latestVersion : null,
    tag: typeof raw.tag === "string" ? raw.tag : null,
    releaseUrl: typeof raw.releaseUrl === "string" ? raw.releaseUrl : null,
    publishedAt: typeof raw.publishedAt === "string" ? raw.publishedAt : null,
    notesMd: typeof raw.notesMd === "string" ? raw.notesMd : null,
    installCommand: typeof raw.installCommand === "string" ? raw.installCommand : null,
    message: typeof raw.message === "string" ? raw.message : null,
  };
}

export function saveUpdateCache(core: B4WorkCore, cache: UpdateCheckCache): void {
  core.setAppStateJson(UPDATE_CACHE_KEY, cache);
}

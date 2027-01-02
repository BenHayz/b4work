import { readFileSync } from "node:fs";
import {
  B4WORK_VERSION,
  type BuildInfo,
  formatDisplayVersion,
  parseBuildInfo,
} from "@b4work/contracts";
import { RELEASE_MANIFEST_PATH } from "./paths.ts";

let cachedBuildInfo: BuildInfo | null | undefined;

/**
 * Reads embedded commit/date metadata from the packaged release's `package.json`,
 * returning null on tagged releases or when running directly from source.
 */
export function readBuildInfo(
  manifestPath: string | null = RELEASE_MANIFEST_PATH,
): BuildInfo | null {
  if (manifestPath === RELEASE_MANIFEST_PATH && cachedBuildInfo !== undefined) {
    return cachedBuildInfo;
  }
  let parsed: BuildInfo | null = null;
  if (manifestPath) {
    try {
      const raw = JSON.parse(readFileSync(manifestPath, "utf8")) as { b4workBuild?: unknown };
      parsed = parseBuildInfo(raw?.b4workBuild);
    } catch {
      parsed = null;
    }
  }
  if (manifestPath === RELEASE_MANIFEST_PATH) {
    cachedBuildInfo = parsed;
  }
  return parsed;
}

/** Human-facing version string, including commit & date for packaged non-release builds. */
export function currentDisplayVersion(build: BuildInfo | null = readBuildInfo()): string {
  return formatDisplayVersion(B4WORK_VERSION, build);
}

import { isNewerVersion } from "@b4work/contracts/updates";

/** Whether a version such as "1.6.0" or "1.7.0-beta.1" came out before another one. */
export function isOlder(version: string, than: string): boolean {
  return isNewerVersion(than, version);
}

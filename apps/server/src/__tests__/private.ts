import { statSync } from "node:fs";
import { expect } from "vitest";

/** Only the user can read the file. On Windows that depends on the folder it's in. */
export function expectPrivate(path: string): void {
  if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
}

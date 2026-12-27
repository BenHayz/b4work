import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { lastingNodePath } from "../paths.ts";

describe.skipIf(process.platform === "win32")("the Node that B4Work starts with later on", () => {
  let folder: string;
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "b4work-paths-"));
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  function addFile(...path: string[]): string {
    const file = join(folder, ...path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "");
    return file;
  }

  it("is the one that Homebrew keeps up to date", () => {
    const lasting = addFile("opt/node@24/bin/node");
    expect(lastingNodePath(addFile("Cellar/node@24/24.1.0/bin/node"))).toBe(lasting);
  });

  it("is the script in the Mac app, because the app itself would open", () => {
    const lasting = addFile("B4Work.app/Contents/Resources/node");
    expect(lastingNodePath(addFile("B4Work.app/Contents/MacOS/B4Work"))).toBe(lasting);
  });

  it("is the one that runs now when there is nothing better", () => {
    for (const path of ["/usr/local/bin/node", addFile("Cellar/node/24.1.0/bin/node")]) {
      expect(lastingNodePath(path)).toBe(path);
    }
  });
});

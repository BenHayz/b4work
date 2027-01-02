import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { B4WORK_VERSION } from "../packages/contracts/src/index.ts";
import { changesIn, isDirectRun, releaseNotes } from "./release-notes.mjs";

const changelog = `# Changelog

What's new.

## Unreleased

- Something for later

## 1.10.0 - 2027-02-01

- **Faster:** lists open at once

### For developers

- Another heading

## 1.1.0 - 2027-01-05

- The first one
`;

describe("release notes", () => {
  it("has the changes of that version only", () => {
    expect(changesIn(changelog, "1.10.0")).toBe(
      "- **Faster:** lists open at once\n\n### For developers\n\n- Another heading",
    );
    expect(changesIn(changelog, "1.1.0")).toBe("- The first one");
  });

  it("refuses a version that the changelog doesn't have, or has nothing about", () => {
    expect(() => changesIn(changelog, "1.2.0")).toThrow("CHANGELOG.md says nothing about 1.2.0");
    expect(() => changesIn("## 2.0.0 - 2027-03-01\n", "2.0.0")).toThrow("says nothing about 2.0.0");
  });

  it("says how to install exactly this version", () => {
    const notes = releaseNotes({
      changelog,
      version: "1.1.0",
      tag: "v1.1.0",
      repository: "example/b4work",
      node: "22.18",
    });
    expect(notes).toContain("- The first one");
    expect(notes).toContain("22.18 or newer");
    expect(notes).toContain(
      "npx --yes https://github.com/example/b4work/releases/download/v1.1.0/b4work.tgz install",
    );
  });

  it("refuses a tag that isn't the version in the code", () => {
    const release = { changelog, version: "1.1.0", repository: "example/b4work", node: "22.18" };
    expect(() => releaseNotes({ ...release, tag: "v1.10.0" })).toThrow(
      "The tag is v1.10.0, but the code is version 1.1.0",
    );
    expect(() => releaseNotes({ ...release, tag: "1.1.0" })).toThrow("The tag is 1.1.0");
  });

  it("prints release notes when executed directly via node (including Node 22.18)", () => {
    const scriptPath = resolve(import.meta.dirname, "release-notes.mjs");
    expect(isDirectRun(scriptPath, pathToFileURL(scriptPath).href)).toBe(true);
    expect(isDirectRun(undefined)).toBe(false);

    const output = execFileSync(process.execPath, [scriptPath, `v${B4WORK_VERSION}`], {
      encoding: "utf8",
      env: { ...process.env, GITHUB_REPOSITORY: "example/b4work" },
    });
    expect(output).toContain(`releases/download/v${B4WORK_VERSION}/b4work.tgz`);
    expect(output).toContain("## Install or update");
  });
});

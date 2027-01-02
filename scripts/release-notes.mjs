#!/usr/bin/env node
// Prints the text for a release on GitHub: how to install that version, and what is new in it.
//
// `node scripts/release-notes.mjs v1.7.0` fails when 1.7.0 isn't the version in the code, so that a
// tag with a typo doesn't become a release. Without a tag it uses the version in the code.
import { readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { B4WORK_VERSION } from "../packages/contracts/src/index.ts";

const root = join(import.meta.dirname, "..");

/** What the changelog says about a version. */
export function changesIn(changelog, version) {
  const part = changelog.split(/^## /m).find((text) => text.split(/\s/, 1)[0] === version);
  const changes = part?.slice(part.indexOf("\n")).trim();
  if (!changes) throw new Error(`CHANGELOG.md says nothing about ${version}`);
  return changes;
}

/** The address has the version in it, because npx keeps using what it once got from an address. */
export function releaseNotes({ changelog, version, tag, repository, node }) {
  if (tag !== `v${version}`) {
    throw new Error(`The tag is ${tag}, but the code is version ${version}`);
  }
  return `${changesIn(changelog, version)}

## Install or update

You need [Node.js](https://nodejs.org) ${node} or newer, on macOS, Linux or Windows. Then run this in a terminal:

\`\`\`bash
npx --yes https://github.com/${repository}/releases/download/${tag}/b4work.tgz install
\`\`\`

If you have an older version, your data stays as it is, and a backup is made first.
`;
}

/** Compares paths after following symlinks so invoking via a symlink still runs the CLI entrypoint. */
export function isDirectRun(argvPath, moduleUrl = import.meta.url) {
  if (!argvPath) return false;
  const selfPath = fileURLToPath(moduleUrl);
  try {
    return realpathSync(argvPath) === realpathSync(selfPath);
  } catch {
    return resolve(argvPath) === resolve(selfPath);
  }
}

if (isDirectRun(process.argv[1], import.meta.url)) {
  const { engines } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const notes = releaseNotes({
    changelog: readFileSync(join(root, "CHANGELOG.md"), "utf8"),
    version: B4WORK_VERSION,
    tag: process.argv[2] || `v${B4WORK_VERSION}`,
    repository: process.env.GITHUB_REPOSITORY ?? "example/b4work",
    node: engines.node.replace(/[^\d.]/g, "").replace(/\.0$/, ""),
  });
  console.log(notes);
}

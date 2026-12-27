#!/usr/bin/env node
// The `b4work` command of a release. It is not bundled, and avoids anything new, so that it still
// runs on an old version of Node to say which one is needed.
import { readFileSync } from "node:fs";

// The Node in the Mac app is the app itself, told so by this. Programs that B4Work starts would
// believe it too, if they are made with Electron as well.
// biome-ignore lint/performance/noDelete: assigning undefined would make it the text "undefined"
delete process.env.ELECTRON_RUN_AS_NODE;

const { engines } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
const parse = (version) => version.match(/\d+/g).map(Number);
const [major, minor] = parse(process.versions.node);
const [neededMajor, neededMinor] = parse(engines.node);

if (major < neededMajor || (major === neededMajor && minor < neededMinor)) {
  console.error(
    `B4Work needs Node.js ${neededMajor}.${neededMinor} or newer, and this is ${process.versions.node}. Get the current version from https://nodejs.org`,
  );
  process.exitCode = 1;
} else {
  // Node 22 warns about its own SQLite with every command, although B4Work is tested with it
  const { emitWarning } = process;
  process.emitWarning = (warning, ...details) => {
    if (!String(warning).startsWith("SQLite is an experimental")) {
      emitWarning.call(process, warning, ...details);
    }
  };
  import("./lib/cli.js");
}

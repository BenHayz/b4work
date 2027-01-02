import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** What `pnpm package` made. */
export const release = join(import.meta.dirname, "../../../dist/b4work");
const releasePkg = JSON.parse(readFileSync(join(release, "package.json"), "utf8"));
export const { version } = releasePkg;
export const displayVersion =
  releasePkg.b4workBuild?.commit && releasePkg.b4workBuild?.date
    ? `${version} (${releasePkg.b4workBuild.commit}, ${releasePkg.b4workBuild.date})`
    : version;

/** Installs the release with npm in a folder of its own, the way people do. */
export function installWithNpm() {
  const folder = mkdtempSync(join(tmpdir(), "b4work-package-"));
  const npm = (...args) =>
    execFileSync("npm", [...args, "--loglevel=error"], {
      cwd: folder,
      encoding: "utf8",
      shell: process.platform === "win32",
    });
  npm("pack", release);
  npm("install", "--offline", `b4work-${version}.tgz`);
  return {
    folder,
    command: join(folder, "node_modules/b4work/b4work.mjs"),
    remove: () => rmSync(folder, { recursive: true, force: true }),
  };
}

/** The settings of the person who runs the tests must not leak in. */
export function environment(settings = {}) {
  const own = Object.entries(process.env).filter(([name]) => !name.startsWith("B4WORK_"));
  return { ...Object.fromEntries(own), ...settings };
}

export function freePort() {
  return new Promise((resolve) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

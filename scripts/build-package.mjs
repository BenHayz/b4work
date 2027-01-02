#!/usr/bin/env node
// Puts a release in dist/b4work: the server as plain JavaScript without dependencies, the web app,
// and the licenses of what is in them. It needs nothing but Node to run.
//
// `pnpm package` clears `apps/web/dist` and builds the web app first.
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import {
  B4WORK_VERSION,
  formatDisplayVersion,
  normalizeGithubRepo,
} from "../packages/contracts/src/index.ts";

const root = join(import.meta.dirname, "..");
const out = join(root, "dist/b4work");
const TEXT_ASSET_RE = /\.(?:js|mjs|css|html|json|webmanifest|svg)$/i;

/** Licenses that allow handing on the code as part of B4Work, as long as their text comes along. */
const ALLOWED_LICENSES = new Set(
  "0BSD Apache-2.0 BSD-2-Clause BSD-3-Clause ISC MIT MIT-0 PSF-2.0 Unlicense".split(" "),
);

/** Deletes `apps/web/dist` so a Turbo cache hit cannot mix with files of an older build. */
export function cleanWebDist(rootDir = root) {
  rmSync(join(rootDir, "apps/web/dist"), { recursive: true, force: true });
}

/** Finds which files in `<webDir>/assets` are reachable from the top-level files of `<webDir>`. */
export function findReachableWebAssets(webDir) {
  const assetsDir = join(webDir, "assets");
  if (!existsSync(assetsDir)) return { assets: [], used: new Set(), unused: [] };

  const assets = readdirSync(assetsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort();

  const queue = readdirSync(webDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && TEXT_ASSET_RE.test(entry.name))
    .map((entry) => join(webDir, entry.name));

  const used = new Set();
  while (queue.length > 0) {
    const file = queue.shift();
    const text = readFileSync(file, "utf8");
    for (const name of assets) {
      if (used.has(name) || !text.includes(name)) continue;
      used.add(name);
      if (TEXT_ASSET_RE.test(name)) {
        queue.push(join(assetsDir, name));
      }
    }
  }

  const unused = assets.filter((name) => !used.has(name));
  return { assets, used, unused };
}

/** Copies the built web app, skipping any stale files in `assets/` that nothing references. */
export function copyWebDist(fromDir, toDir) {
  const { assets, used } = findReachableWebAssets(fromDir);
  const assetsDir = join(fromDir, "assets");
  const assetSet = new Set(assets);
  cpSync(fromDir, toDir, {
    recursive: true,
    filter: (src) => {
      if (dirname(src) === assetsDir && assetSet.has(basename(src))) {
        return used.has(basename(src));
      }
      return true;
    },
  });
}

function thirdPartyLicenses() {
  const listed = execFileSync("pnpm", ["licenses", "list", "--prod", "--json"], {
    cwd: root,
    encoding: "utf8",
    shell: process.platform === "win32",
  });
  const packages = Object.values(JSON.parse(listed)).flat();
  const texts = packages.flatMap(({ name, versions, license, homepage, paths }) => {
    const choices = license.replace(/[()]/g, "").split(" OR ");
    if (!choices.some((choice) => ALLOWED_LICENSES.has(choice))) {
      throw new Error(`${name} has the license "${license}", which is not on the list`);
    }
    return paths.map((path, index) => {
      const file = readdirSync(path).find((entry) => /^(licen[cs]e|copying)/i.test(entry));
      const text = file ? readFileSync(join(path, file), "utf8").trim() : `License: ${license}`;
      return `${name} ${versions[index]}\n${homepage ?? ""}\n\n${text}\n`;
    });
  });
  const intro = "B4Work includes code from these projects. Thank you to everyone behind them.\n";
  return [intro, ...texts.sort()].join(`\n${"-".repeat(80)}\n\n`);
}

function detectReleaseRepository() {
  const fromEnv = process.env.GITHUB_REPOSITORY ?? process.env.B4WORK_UPDATE_REPO;
  if (fromEnv) return normalizeGithubRepo(fromEnv);
  try {
    const remote = execFileSync("git", ["remote", "get-url", "origin"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return normalizeGithubRepo(remote);
  } catch {
    return null;
  }
}

/**
 * Detects commit SHA and date for non-release builds. Returns null when HEAD is a clean
 * checkout tagged with `v<version>` (an official release) or when git metadata is unavailable.
 */
export function detectBuildInfo(rootDir = root, version = B4WORK_VERSION) {
  const git = (args) =>
    execFileSync("git", args, {
      cwd: rootDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  try {
    const commit = git(["rev-parse", "--short=7", "HEAD"]);
    const date = git(["show", "-s", "--format=%cs", "HEAD"]);
    if (!commit || !date) return null;
    const tags = git(["tag", "--points-at", "HEAD"])
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const isDirty = git(["status", "--porcelain"]).length > 0;
    if (tags.includes(`v${version}`) && !isDirty) {
      return null;
    }
    return { commit, date };
  } catch {
    return null;
  }
}

/** Builds the published package.json manifest for `dist/b4work` (GitHub Release tarball and npm). */
export function buildReleaseManifest({ version, engines, repository, build = null }) {
  return {
    name: "b4work",
    version,
    description: "A local-first project manager and daily tracker that AI agents can work in",
    keywords: [
      "project-management",
      "tasks",
      "daily-planner",
      "local-first",
      "sqlite",
      "mcp",
      "ai-agents",
    ],
    ...(repository
      ? {
          homepage: `https://github.com/${repository}#readme`,
          bugs: { url: `https://github.com/${repository}/issues` },
          repository: { type: "git", url: `https://github.com/${repository}.git` },
        }
      : {}),
    license: "MIT",
    type: "module",
    bin: { b4work: "b4work.mjs" },
    engines,
    ...(build ? { b4workBuild: build } : {}),
  };
}

async function buildPackage() {
  if (!existsSync(join(root, "apps/web/dist/index.html"))) {
    throw new Error("The web app is not built yet. Use `pnpm package`, which does that first.");
  }
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });

  await build({
    absWorkingDir: root,
    entryPoints: {
      cli: "apps/server/src/cli.ts",
      daemon: "apps/server/src/index.ts",
      mcp: "apps/server/src/mcp-entry.ts",
      offsiteWorker: "packages/core/src/offsiteWorker.ts",
    },
    outdir: join(out, "lib"),
    bundle: true,
    splitting: true, // Puts shared code in files of its own, and what is rarely used too
    format: "esm",
    platform: "node",
    target: "node22",
    mainFields: ["module", "main"], // Packages that have both hide in `main` which files they need
    // Some dependencies are CommonJS and ask for Node's own modules this way
    banner: {
      js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
    },
    legalComments: "none",
    logLevel: "warning",
  });

  cpSync(join(root, "apps/server/b4work.mjs"), join(out, "b4work.mjs"));
  copyWebDist(join(root, "apps/web/dist"), join(out, "web"));
  cpSync(join(root, "LICENSE"), join(out, "LICENSE"));
  cpSync(join(root, "README.md"), join(out, "README.md"));
  cpSync(join(root, "CHANGELOG.md"), join(out, "CHANGELOG.md"));
  writeFileSync(join(out, "THIRD-PARTY-LICENSES.txt"), thirdPartyLicenses());

  const { engines } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const repository = detectReleaseRepository();
  const buildInfo = detectBuildInfo(root, B4WORK_VERSION);
  const manifest = buildReleaseManifest({
    version: B4WORK_VERSION,
    engines,
    repository,
    build: buildInfo,
  });
  writeFileSync(join(out, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`B4Work ${formatDisplayVersion(B4WORK_VERSION, buildInfo)} is in ${out}`);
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

const isMain = isDirectRun(process.argv[1], import.meta.url);
if (isMain) {
  if (process.argv.includes("--clean-web")) {
    cleanWebDist(root);
    process.exit(0);
  }
  await buildPackage();
}

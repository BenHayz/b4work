import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  formatDisplayVersion,
  isNewerVersion,
  normalizeGithubRepo,
  parseBuildInfo,
  parseSemver,
} from "../packages/contracts/src/index.ts";
import {
  buildReleaseManifest,
  cleanWebDist,
  copyWebDist,
  detectBuildInfo,
  findReachableWebAssets,
  isDirectRun,
} from "./build-package.mjs";

const tempDirs = [];

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), "b4work-pkg-script-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("build-package web dist hygiene", () => {
  it("clears apps/web/dist cleanly even when stale files exist or the folder is missing", () => {
    const root = makeTempDir();
    cleanWebDist(root); // Missing folder should not throw

    const assetsDir = join(root, "apps/web/dist/assets");
    mkdirSync(assetsDir, { recursive: true });
    writeFileSync(join(assetsDir, "stale-old.js"), "console.log('old');");
    expect(existsSync(join(assetsDir, "stale-old.js"))).toBe(true);

    cleanWebDist(root);
    expect(existsSync(join(root, "apps/web/dist"))).toBe(false);
  });

  it("finds unreachable older assets and copies only files belonging to the current build", () => {
    const root = makeTempDir();
    const src = join(root, "src-web");
    const dst = join(root, "dst-web");
    mkdirSync(join(src, "assets"), { recursive: true });

    // Current build files referenced from index.html -> index-new.js -> lazy-new.js + lazy-new.css
    writeFileSync(
      join(src, "index.html"),
      '<link rel="stylesheet" href="/assets/index-new.css"><script type="module" src="/assets/index-new.js"></script>',
    );
    writeFileSync(join(src, "icon.svg"), "<svg/>");
    writeFileSync(join(src, "assets/index-new.css"), "body{}");
    writeFileSync(
      join(src, "assets/index-new.js"),
      'import("./lazy-new.js"); const css = "assets/lazy-new.css";',
    );
    writeFileSync(join(src, "assets/lazy-new.js"), "export const ok = 1;");
    writeFileSync(join(src, "assets/lazy-new.css"), ".lazy{}");

    // Stale files from an older build (including mutually-referencing stale chunks!)
    writeFileSync(join(src, "assets/index-old.js"), 'import("./lazy-old.js");');
    writeFileSync(join(src, "assets/lazy-old.js"), 'import("./index-old.js");');
    writeFileSync(join(src, "assets/orphan-old.css"), ".old{}");

    const report = findReachableWebAssets(src);
    expect(report.unused).toEqual(["index-old.js", "lazy-old.js", "orphan-old.css"]);
    expect([...report.used].sort()).toEqual([
      "index-new.css",
      "index-new.js",
      "lazy-new.css",
      "lazy-new.js",
    ]);

    copyWebDist(src, dst);
    expect(existsSync(join(dst, "index.html"))).toBe(true);
    expect(existsSync(join(dst, "icon.svg"))).toBe(true);
    expect(existsSync(join(dst, "assets/index-new.js"))).toBe(true);
    expect(existsSync(join(dst, "assets/lazy-new.js"))).toBe(true);
    expect(existsSync(join(dst, "assets/lazy-new.css"))).toBe(true);
    expect(existsSync(join(dst, "assets/index-old.js"))).toBe(false);
    expect(existsSync(join(dst, "assets/lazy-old.js"))).toBe(false);
    expect(existsSync(join(dst, "assets/orphan-old.css"))).toBe(false);
  });

  it("clears apps/web/dist before running turbo build in package.json scripts", () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dirname, "../package.json"), "utf8"));
    expect(pkg.scripts.build).toMatch(
      /^node scripts\/build-package\.mjs --clean-web && turbo run build/,
    );
    expect(pkg.scripts.package).toMatch(
      /^node scripts\/build-package\.mjs --clean-web && turbo run build --filter=@b4work\/web && node scripts\/build-package\.mjs$/,
    );
  });

  it("treats symlinked script invocations as direct entrypoint runs", () => {
    if (process.platform === "win32") return;
    const temp = makeTempDir();
    const target = join(temp, "real-script.mjs");
    const link = join(temp, "link-script.mjs");
    writeFileSync(target, "// real\n");
    symlinkSync(target, link);

    expect(isDirectRun(link, pathToFileURL(target).href)).toBe(true);
    expect(isDirectRun(undefined, pathToFileURL(target).href)).toBe(false);
    expect(isDirectRun(join(temp, "other.mjs"), pathToFileURL(target).href)).toBe(false);
  });

  it("builds an npm-ready release manifest whose repository URL round-trips through normalizeGithubRepo", () => {
    const manifest = buildReleaseManifest({
      version: "1.8.0",
      engines: { node: ">=22.18.0" },
      repository: "example/b4work",
    });
    expect(manifest.name).toBe("b4work");
    expect(manifest.license).toBe("MIT");
    expect(manifest.bin).toEqual({ b4work: "b4work.mjs" });
    expect(manifest.homepage).toBe("https://github.com/example/b4work#readme");
    expect(manifest.bugs).toEqual({ url: "https://github.com/example/b4work/issues" });
    expect(manifest.repository).toEqual({
      type: "git",
      url: "https://github.com/example/b4work.git",
    });
    expect(normalizeGithubRepo(manifest.repository.url)).toBe("example/b4work");
    expect(normalizeGithubRepo(`git+${manifest.repository.url}`)).toBe("example/b4work");

    const withoutRepo = buildReleaseManifest({
      version: "1.8.0",
      engines: { node: ">=22.18.0" },
      repository: null,
    });
    expect(withoutRepo.repository).toBeUndefined();
    expect(withoutRepo.homepage).toBeUndefined();
    expect(withoutRepo.bugs).toBeUndefined();
    expect(withoutRepo.b4workBuild).toBeUndefined();

    const devManifest = buildReleaseManifest({
      version: "1.9.0",
      engines: { node: ">=22.18.0" },
      repository: "example/b4work",
      build: { commit: "da8704c", date: "2026-12-25" },
    });
    expect(devManifest.version).toBe("1.9.0");
    expect(devManifest.b4workBuild).toEqual({ commit: "da8704c", date: "2026-12-25" });
    expect(formatDisplayVersion(devManifest.version, parseBuildInfo(devManifest.b4workBuild))).toBe(
      "1.9.0 (da8704c, Dec 25)",
    );
    expect(formatDisplayVersion(devManifest.version, null)).toBe("1.9.0");
    expect(parseSemver(devManifest.version)).toEqual({
      major: 1,
      minor: 9,
      patch: 0,
      prerelease: null,
    });
    expect(isNewerVersion("1.10.0", devManifest.version)).toBe(true);
    expect(isNewerVersion("1.9.0", devManifest.version)).toBe(false);
  });

  it("detects commit & date for non-release commits and omits build metadata on clean release tags (#67)", () => {
    const repo = makeTempDir();
    const git = (args, env = {}) =>
      execFileSync("git", args, {
        cwd: repo,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Alex",
          GIT_AUTHOR_EMAIL: "alex@example.com",
          GIT_COMMITTER_NAME: "Alex",
          GIT_COMMITTER_EMAIL: "alex@example.com",
          GIT_AUTHOR_DATE: "2026-12-25T15:30:00Z",
          GIT_COMMITTER_DATE: "2026-12-25T15:30:00Z",
          ...env,
        },
      }).trim();

    git(["init"]);
    writeFileSync(join(repo, "README.md"), "hello\n");
    git(["add", "README.md"]);
    git(["commit", "-m", "Initial"]);
    const sha = git(["rev-parse", "--short=7", "HEAD"]);

    // Non-release commit -> includes short sha & ISO date
    expect(detectBuildInfo(repo, "1.9.0")).toEqual({ commit: sha, date: "2026-12-25" });

    // Clean tagged release matching v<version> -> null (clean release version)
    git(["tag", "v1.9.0"]);
    expect(detectBuildInfo(repo, "1.9.0")).toBeNull();

    // Dirty working tree on a tagged commit -> still shows dev build metadata
    writeFileSync(join(repo, "README.md"), "modified\n");
    expect(detectBuildInfo(repo, "1.9.0")).toEqual({ commit: sha, date: "2026-12-25" });
  });
});

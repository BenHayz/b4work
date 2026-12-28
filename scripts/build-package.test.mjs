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
import { normalizeGithubRepo } from "../packages/contracts/src/index.ts";
import {
  buildReleaseManifest,
  cleanWebDist,
  copyWebDist,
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
  });
});

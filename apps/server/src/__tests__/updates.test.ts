import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import {
  type AboutPayload,
  isNewerVersion,
  normalizeGithubRepo,
  parseChangelog,
  parseSemver,
  type UpdateStatus,
} from "@b4work/contracts";
import { B4WorkCore, buildWorkspaceJsonExport, updateUpdateSettings } from "@b4work/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.ts";
import { helpText } from "../cli-help.ts";
import { type CliUpdateInstallerParams, runUpdateCommand } from "../cli-update.ts";
import { usualDbPath } from "../paths.ts";
import {
  createUpdateChecker,
  type DetachedInstallerParams,
  type ReleaseFetchResult,
} from "../updates.ts";
import { extractReleaseTarball } from "../updateTarball.ts";

const execFileAsync = promisify(execFile);
const CLI_ENTRY = resolve(import.meta.dirname, "../cli.ts");

const AUTH_TOKEN = "updates-test-human-token-0123456789";
const AGENT_TOKEN = "updates-test-agent-token-0123456789";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "b4work-updates-test-"));
  tempDirs.push(dir);
  return dir;
}

interface TarEntrySpec {
  name: string;
  content?: string | Buffer;
  typeflag?: string;
  mode?: number;
  paxPath?: string;
}

/** Builds a valid POSIX ustar tar.gz buffer in memory for offline extraction tests. */
function buildTarGz(entries: TarEntrySpec[]): Buffer {
  const blocks: Buffer[] = [];

  const makeHeader = (params: {
    name: string;
    size: number;
    typeflag: string;
    mode: number;
  }): Buffer => {
    const header = Buffer.alloc(512, 0);
    header.write(params.name.slice(0, 100), 0, "utf8");
    header.write(`${params.mode.toString(8).padStart(7, "0")}\0`, 100, "ascii");
    header.write("0000000\0", 108, "ascii");
    header.write("0000000\0", 116, "ascii");
    header.write(`${params.size.toString(8).padStart(11, "0")}\0`, 124, "ascii");
    header.write(
      `${Math.floor(Date.now() / 1000)
        .toString(8)
        .padStart(11, "0")}\0`,
      136,
      "ascii",
    );
    header.fill(0x20, 148, 156);
    header.write(params.typeflag, 156, 1, "ascii");
    header.write("ustar\0", 257, "ascii");
    header.write("00", 263, "ascii");
    let checksum = 0;
    for (let i = 0; i < 512; i += 1) checksum += header[i] ?? 0;
    header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
    return header;
  };

  const pushEntry = (header: Buffer, data: Buffer) => {
    blocks.push(header);
    if (data.length > 0) {
      blocks.push(data);
      const remainder = data.length % 512;
      if (remainder !== 0) blocks.push(Buffer.alloc(512 - remainder, 0));
    }
  };

  for (const entry of entries) {
    if (entry.paxPath) {
      const body = `path=${entry.paxPath}\n`;
      let record = `${Buffer.byteLength(body) + 2} ${body}`;
      record = `${Buffer.byteLength(record)} ${body}`;
      const paxBuf = Buffer.from(record, "utf8");
      pushEntry(
        makeHeader({ name: "PaxHeaders/entry", size: paxBuf.length, typeflag: "x", mode: 0o644 }),
        paxBuf,
      );
    }
    const typeflag = entry.typeflag ?? "0";
    const data =
      typeflag === "5" || entry.content === undefined
        ? Buffer.alloc(0)
        : Buffer.isBuffer(entry.content)
          ? entry.content
          : Buffer.from(entry.content, "utf8");
    pushEntry(
      makeHeader({
        name: entry.name,
        size: data.length,
        typeflag,
        mode: entry.mode ?? (typeflag === "5" ? 0o755 : 0o644),
      }),
      data,
    );
  }

  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

function buildValidReleaseTarball(version: string): Buffer {
  return buildTarGz([
    { name: "package/", typeflag: "5" },
    {
      name: "package/package.json",
      content: JSON.stringify({ name: "b4work", version, type: "module" }),
    },
    { name: "package/b4work.mjs", content: "#!/usr/bin/env node\n", mode: 0o755 },
    { name: "package/lib/cli.js", content: "export {};\n" },
    { name: "package/web/index.html", content: "<!doctype html><html></html>\n" },
    {
      name: "package/web/assets/short.js",
      paxPath: `package/web/assets/${"nested-".repeat(16)}chunk.js`,
      content: "console.log('ok');\n",
    },
  ]);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("version, repository, and changelog parsing", () => {
  it("parses and compares semantic versions accurately", () => {
    expect(parseSemver("v1.8.0")).toEqual({ major: 1, minor: 8, patch: 0, prerelease: null });
    expect(parseSemver("1.8.0-rc.1")).toEqual({ major: 1, minor: 8, patch: 0, prerelease: "rc.1" });
    expect(parseSemver("not-a-version")).toBeNull();

    expect(isNewerVersion("1.7.1", "1.7.0")).toBe(true);
    expect(isNewerVersion("1.10.0", "1.7.0")).toBe(true);
    expect(isNewerVersion("v2.0.0", "1.9.9")).toBe(true);
    expect(isNewerVersion("1.7.0", "1.7.0")).toBe(false);
    expect(isNewerVersion("1.6.9", "1.7.0")).toBe(false);
    expect(isNewerVersion("1.7.0-beta.1", "1.7.0")).toBe(false);
    expect(isNewerVersion("1.7.0", "1.7.0-beta.1")).toBe(true);
  });

  it("normalizes valid GitHub repository inputs and rejects unsafe values", () => {
    expect(normalizeGithubRepo("example/b4work")).toBe("example/b4work");
    expect(normalizeGithubRepo("https://github.com/example/b4work")).toBe("example/b4work");
    expect(normalizeGithubRepo("https://github.com/example/b4work.git")).toBe("example/b4work");
    expect(normalizeGithubRepo("git+https://github.com/example/b4work.git")).toBe("example/b4work");
    expect(normalizeGithubRepo("git@github.com:example/b4work.git")).toBe("example/b4work");
    expect(normalizeGithubRepo("ssh://git@github.com/example/b4work.git")).toBe("example/b4work");

    expect(normalizeGithubRepo("https://evil.example/a/b")).toBeNull();
    expect(normalizeGithubRepo("example/b4work?x=1")).toBeNull();
    expect(normalizeGithubRepo("../b4work")).toBeNull();
    expect(normalizeGithubRepo("onlyone")).toBeNull();
    expect(normalizeGithubRepo("a/b/c")).toBeNull();
    expect(normalizeGithubRepo("")).toBeNull();
  });

  it("parses CHANGELOG.md headings with and without dates", () => {
    const entries = parseChangelog(`# Changelog

## Unreleased

- **New thing:** works quietly

## 1.7.0 - 2026-12-23

- **First release:** ready for daily use

## 1.6.0

- Earlier work
`);
    expect(entries).toEqual([
      { version: "Unreleased", date: null, notesMd: "- **New thing:** works quietly" },
      {
        version: "1.7.0",
        date: "2026-12-23",
        notesMd: "- **First release:** ready for daily use",
      },
      { version: "1.6.0", date: null, notesMd: "- Earlier work" },
    ]);
  });
});

describe("release tarball extraction safety", () => {
  it("extracts a valid npm-pack release tarball including PAX long paths and executable bits", () => {
    const dest = makeTempDir();
    const extracted = extractReleaseTarball(buildValidReleaseTarball("1.8.0"), dest, "1.8.0");
    expect(extracted.version).toBe("1.8.0");
    expect(extracted.fileCount).toBe(5);
    expect(existsSync(join(extracted.releaseDir, "b4work.mjs"))).toBe(true);
    expect(existsSync(join(extracted.releaseDir, "web/index.html"))).toBe(true);
    expect(
      existsSync(join(extracted.releaseDir, `web/assets/${"nested-".repeat(16)}chunk.js`)),
    ).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(join(extracted.releaseDir, "b4work.mjs")).mode & 0o100).toBe(0o100);
    }
  });

  it("rejects path traversal, symlinks, absolute paths, version mismatches, and corrupt archives", () => {
    expect(() =>
      extractReleaseTarball(
        buildTarGz([{ name: "package/../escape.txt", content: "bad" }]),
        makeTempDir(),
        "1.8.0",
      ),
    ).toThrow(/invalid path segment/i);

    expect(() =>
      extractReleaseTarball(
        buildTarGz([{ name: "/etc/passwd", content: "bad" }]),
        makeTempDir(),
        "1.8.0",
      ),
    ).toThrow(/absolute file path/i);

    expect(() =>
      extractReleaseTarball(
        buildTarGz([{ name: "package/link", typeflag: "2" }]),
        makeTempDir(),
        "1.8.0",
      ),
    ).toThrow(/unsupported entry type/i);

    expect(() =>
      extractReleaseTarball(buildValidReleaseTarball("1.7.0"), makeTempDir(), "1.8.0"),
    ).toThrow(/expected 1\.8\.0/i);

    expect(() => extractReleaseTarball(Buffer.from("not gzip"), makeTempDir(), "1.8.0")).toThrow(
      /corrupted/i,
    );

    expect(() =>
      extractReleaseTarball(
        buildTarGz([
          {
            name: "package/package.json",
            content: JSON.stringify({ name: "b4work", version: "1.8.0" }),
          },
        ]),
        makeTempDir(),
        "1.8.0",
      ),
    ).toThrow(/incomplete/i);
  });
});

describe("update checker and /api/about routes", () => {
  function setup(options: {
    currentVersion?: string;
    fetchResult?: ReleaseFetchResult;
    defaultRepository?: { repository: string; source: "package" | "git" } | null;
    selfInstallSupport?: { supported: boolean; reason: string | null };
    dataDir?: string | null;
    downloadTarball?: (params: {
      repository: string;
      tag: string;
      onProgress: (percent: number | null) => void;
    }) => Promise<Buffer>;
    onLaunchInstaller?: (params: DetachedInstallerParams) => Promise<void> | void;
  }) {
    const dir = makeTempDir();
    const dataDir = options.dataDir !== undefined ? options.dataDir : join(dir, "data");
    const changelogPath = join(dir, "CHANGELOG.md");
    writeFileSync(
      changelogPath,
      "# Changelog\n\n## Unreleased\n\n- Upcoming polish\n\n## 1.7.0 - 2026-12-23\n\n- Initial release\n",
    );
    const core = new B4WorkCore(":memory:");
    let currentFetchResult: ReleaseFetchResult = options.fetchResult ?? { kind: "not_found" };
    let fetchCount = 0;
    const launched: DetachedInstallerParams[] = [];

    const updateChecker = createUpdateChecker(core, {
      currentVersion: options.currentVersion ?? "1.7.0",
      changelogPath,
      dataDir,
      defaultRepository:
        options.defaultRepository !== undefined
          ? options.defaultRepository
          : { repository: "example/b4work", source: "package" },
      selfInstallSupport: options.selfInstallSupport ?? { supported: true, reason: null },
      fetchLatestRelease: async () => {
        fetchCount += 1;
        return currentFetchResult;
      },
      downloadReleaseTarball:
        options.downloadTarball ??
        (async ({ onProgress }) => {
          onProgress(50);
          onProgress(100);
          return buildValidReleaseTarball("1.8.0");
        }),
      launchInstaller: async (params) => {
        launched.push(params);
        await options.onLaunchInstaller?.(params);
      },
    });
    const app = createApp(core, {
      authToken: AUTH_TOKEN,
      agentToken: AGENT_TOKEN,
      updateChecker,
    });
    const req = (method: string, path: string, body?: unknown, token = AUTH_TOKEN) =>
      app.request(`http://127.0.0.1:4310${path}`, {
        method,
        headers: {
          host: "127.0.0.1:4310",
          authorization: `Bearer ${token}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    const json = async <T>(
      method: string,
      path: string,
      body?: unknown,
      token = AUTH_TOKEN,
    ): Promise<T> => (await req(method, path, body, token)).json() as Promise<T>;
    return {
      core,
      dataDir,
      req,
      json,
      launched,
      setFetchResult: (next: ReleaseFetchResult) => {
        currentFetchResult = next;
      },
      getFetchCount: () => fetchCount,
    };
  }

  it("starts off by default, serves bundled changelog, and detects newer releases with install command", async () => {
    const { core, req, json, getFetchCount } = setup({
      currentVersion: "1.7.0",
      fetchResult: {
        kind: "ok",
        release: {
          tagName: "v1.8.0",
          htmlUrl: "https://github.com/example/b4work/releases/tag/v1.8.0",
          publishedAt: "2027-01-10T12:00:00Z",
          body: "- Faster search\n- Quiet update checks",
          draft: false,
          prerelease: false,
          hasTarballAsset: true,
        },
      },
    });
    try {
      const initial = await json<AboutPayload>("GET", "/api/about");
      expect(getFetchCount()).toBe(0);
      expect(initial.update.state).toBe("idle");
      expect(initial.update.autoCheck).toBe(false);
      expect(initial.update.repository).toBe("example/b4work");
      expect(initial.update.install.supported).toBe(true);
      expect(initial.update.install.phase).toBe("idle");
      expect(initial.changelog.map((c) => c.version)).toEqual(["Unreleased", "1.7.0"]);

      const checkRes = await req("POST", "/api/about/check-updates", {});
      expect(checkRes.status).toBe(200);
      const { update } = (await checkRes.json()) as { update: UpdateStatus };
      expect(getFetchCount()).toBe(1);
      expect(update.state).toBe("update_available");
      expect(update.latestVersion).toBe("1.8.0");
      expect(update.releaseUrl).toBe("https://github.com/example/b4work/releases/tag/v1.8.0");
      expect(update.installCommand).toBe(
        "npx --yes https://github.com/example/b4work/releases/download/v1.8.0/b4work.tgz install",
      );
      expect(update.notesMd).toContain("Faster search");
      expect(update.install.supported).toBe(true);

      // Subsequent /api/about returns cached status without hitting GitHub again
      const after = await json<AboutPayload>("GET", "/api/about");
      expect(getFetchCount()).toBe(1);
      expect(after.update.state).toBe("update_available");
      expect(after.update.latestVersion).toBe("1.8.0");

      // Computer-local update settings and cache are excluded from workspace exports
      const exported = buildWorkspaceJsonExport(core);
      expect("update_settings" in exported.appState).toBe(false);
      expect("update_cache" in exported.appState).toBe(false);
    } finally {
      core.close();
    }
  });

  it("reports up_to_date when current version matches or exceeds the latest release", async () => {
    const { core, json } = setup({
      currentVersion: "1.8.0",
      fetchResult: {
        kind: "ok",
        release: {
          tagName: "v1.8.0",
          htmlUrl: "https://github.com/example/b4work/releases/tag/v1.8.0",
          publishedAt: "2027-01-10T12:00:00Z",
          body: "- Current release",
          draft: false,
          prerelease: false,
          hasTarballAsset: true,
        },
      },
    });
    try {
      const { update } = await json<{ update: UpdateStatus }>(
        "POST",
        "/api/about/check-updates",
        {},
      );
      expect(update.state).toBe("up_to_date");
      expect(update.latestVersion).toBe("1.8.0");
      expect(update.installCommand).toBeNull();
    } finally {
      core.close();
    }
  });

  it("handles rate limits, offline errors, missing releases, and prereleases gracefully", async () => {
    const { core, json, setFetchResult } = setup({ currentVersion: "1.7.0" });
    try {
      setFetchResult({ kind: "not_found" });
      let body = await json<{ update: UpdateStatus }>("POST", "/api/about/check-updates", {});
      expect(body.update.state).toBe("unavailable");
      expect(body.update.message).toContain("No published releases");

      setFetchResult({ kind: "rate_limited" });
      body = await json<{ update: UpdateStatus }>("POST", "/api/about/check-updates", {});
      expect(body.update.state).toBe("error");
      expect(body.update.message).toContain("rate limit");

      setFetchResult({ kind: "error", message: "Could not reach GitHub." });
      body = await json<{ update: UpdateStatus }>("POST", "/api/about/check-updates", {});
      expect(body.update.state).toBe("error");
      expect(body.update.message).toBe("Could not reach GitHub.");

      setFetchResult({
        kind: "ok",
        release: {
          tagName: "v1.9.0-beta.1",
          htmlUrl: "https://github.com/example/b4work/releases/tag/v1.9.0-beta.1",
          publishedAt: null,
          body: "Beta",
          draft: false,
          prerelease: true,
          hasTarballAsset: false,
        },
      });
      body = await json<{ update: UpdateStatus }>("POST", "/api/about/check-updates", {});
      expect(body.update.state).toBe("unavailable");
    } finally {
      core.close();
    }
  });

  it("validates repository settings, blocks 1-click install on custom repos, and blocks agents", async () => {
    const { core, req, json } = setup({
      currentVersion: "1.7.0",
      fetchResult: {
        kind: "ok",
        release: {
          tagName: "v1.8.0",
          htmlUrl: "https://github.com/example/b4work/releases/tag/v1.8.0",
          publishedAt: null,
          body: "",
          draft: false,
          prerelease: false,
          hasTarballAsset: true,
        },
      },
    });
    try {
      // Agent token is rejected from reading/modifying/triggering update endpoints
      expect((await req("GET", "/api/about", undefined, AGENT_TOKEN)).status).toBe(403);
      expect((await req("POST", "/api/about/check-updates", {}, AGENT_TOKEN)).status).toBe(403);
      expect((await req("POST", "/api/about/install-update", {}, AGENT_TOKEN)).status).toBe(403);
      expect(
        (await req("PATCH", "/api/about/update-settings", { autoCheck: true }, AGENT_TOKEN)).status,
      ).toBe(403);

      // Populate cache
      await req("POST", "/api/about/check-updates", {});
      expect((await json<AboutPayload>("GET", "/api/about")).update.state).toBe("update_available");

      // Invalid repo rejected with 422
      const invalid = await req("PATCH", "/api/about/update-settings", {
        repository: "https://evil.example/a/b",
      });
      expect(invalid.status).toBe(422);

      // Valid custom repo override clears cache and disables 1-click install for safety
      const updated = await json<{ update: UpdateStatus }>("PATCH", "/api/about/update-settings", {
        autoCheck: true,
        repository: "https://github.com/alex/custom-fork.git",
      });
      expect(updated.update.autoCheck).toBe(true);
      expect(updated.update.repository).toBe("alex/custom-fork");
      expect(updated.update.repositorySource).toBe("setting");
      expect(updated.update.state).toBe("idle");
      expect(updated.update.install.supported).toBe(false);
      expect(updated.update.install.unsupportedReason).toMatch(/built-in release source/i);

      // Attempting 1-click install on a custom repository is refused with 422
      const blocked = await req("POST", "/api/about/install-update", {});
      expect(blocked.status).toBe(422);

      // After a simulated app upgrade to 1.8.0, a cached 1.8.0 check from 1.7.0 is discarded
      await req("POST", "/api/about/check-updates", {});
      const upgradedChecker = createUpdateChecker(core, {
        currentVersion: "1.8.0",
        defaultRepository: { repository: "example/b4work", source: "package" },
      });
      expect(upgradedChecker.getStatus().state).toBe("idle");
    } finally {
      core.close();
    }
  });

  it("downloads, verifies, hands off to detached installer, blocks concurrent installs, and surfaces helper failures", async () => {
    const { core, dataDir, req, json, launched } = setup({
      currentVersion: "1.7.0",
      fetchResult: {
        kind: "ok",
        release: {
          tagName: "v1.8.0",
          htmlUrl: "https://github.com/example/b4work/releases/tag/v1.8.0",
          publishedAt: "2027-01-10T12:00:00Z",
          body: "- One-click update",
          draft: false,
          prerelease: false,
          hasTarballAsset: true,
        },
      },
    });
    try {
      await req("POST", "/api/about/check-updates", {});
      const installRes = await req("POST", "/api/about/install-update", {});
      expect(installRes.status).toBe(200);
      const started = (await installRes.json()) as { update: UpdateStatus };
      expect(started.update.install.phase).toBe("downloading");
      expect(started.update.install.targetVersion).toBe("1.8.0");

      await vi.waitFor(async () => {
        const about = await json<AboutPayload>("GET", "/api/about");
        expect(about.update.install.phase).toBe("restarting");
      });

      expect(launched).toHaveLength(1);
      const launch = launched[0];
      expect(launch?.targetVersion).toBe("1.8.0");
      expect(launch?.fromVersion).toBe("1.7.0");
      expect(existsSync(join(launch?.releaseDir ?? "", "b4work.mjs"))).toBe(true);
      expect(existsSync(join(launch?.releaseDir ?? "", "package.json"))).toBe(true);

      // Concurrent install request while restarting is rejected with 409
      const duplicate = await req("POST", "/api/about/install-update", {});
      expect(duplicate.status).toBe(409);

      // When the external installer writes a failure (e.g. rollback), GET /api/about surfaces it immediately
      const statusFile = join(dataDir ?? "", "update-install.json");
      writeFileSync(
        statusFile,
        JSON.stringify({
          phase: "failed",
          fromVersion: "1.7.0",
          targetVersion: "1.8.0",
          error: "Port 4310 is in use. The version you had is running again.",
          updatedAt: new Date().toISOString(),
        }),
      );
      const afterFail = await json<AboutPayload>("GET", "/api/about");
      expect(afterFail.update.install.phase).toBe("failed");
      expect(afterFail.update.install.error).toContain("Port 4310 is in use");

      // A stale restarting state (>3 min old) degrades to failed rather than spinning forever
      writeFileSync(
        statusFile,
        JSON.stringify({
          phase: "restarting",
          fromVersion: "1.7.0",
          targetVersion: "1.8.0",
          error: null,
          updatedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
        }),
      );
      const stale = await json<AboutPayload>("GET", "/api/about");
      expect(stale.update.install.phase).toBe("failed");
      expect(stale.update.install.error).toMatch(/did not finish/i);

      // Once booted on the upgraded version 1.8.0, update-install.json is cleaned up
      const upgradedChecker = createUpdateChecker(core, {
        currentVersion: "1.8.0",
        dataDir,
        defaultRepository: { repository: "example/b4work", source: "package" },
        selfInstallSupport: { supported: true, reason: null },
      });
      expect(upgradedChecker.getStatus().install.phase).toBe("idle");
      expect(existsSync(statusFile)).toBe(false);
    } finally {
      core.close();
    }
  });

  it("refuses 1-click install when running from a source checkout and records download/extraction errors", async () => {
    const devSetup = setup({
      currentVersion: "1.7.0",
      selfInstallSupport: {
        supported: false,
        reason:
          "In-app updates run in the installed app. From a source checkout, run pnpm install:app.",
      },
      fetchResult: {
        kind: "ok",
        release: {
          tagName: "v1.8.0",
          htmlUrl: "https://github.com/example/b4work/releases/tag/v1.8.0",
          publishedAt: null,
          body: "",
          draft: false,
          prerelease: false,
          hasTarballAsset: true,
        },
      },
    });
    try {
      await devSetup.req("POST", "/api/about/check-updates", {});
      const blocked = await devSetup.req("POST", "/api/about/install-update", {});
      expect(blocked.status).toBe(422);
    } finally {
      devSetup.core.close();
    }

    const badDownload = setup({
      currentVersion: "1.7.0",
      fetchResult: {
        kind: "ok",
        release: {
          tagName: "v1.8.0",
          htmlUrl: "https://github.com/example/b4work/releases/tag/v1.8.0",
          publishedAt: null,
          body: "",
          draft: false,
          prerelease: false,
          hasTarballAsset: true,
        },
      },
      downloadTarball: async () => Buffer.from("corrupted-tarball"),
    });
    try {
      await badDownload.req("POST", "/api/about/check-updates", {});
      await badDownload.req("POST", "/api/about/install-update", {});
      await vi.waitFor(async () => {
        const about = await badDownload.json<AboutPayload>("GET", "/api/about");
        expect(about.update.install.phase).toBe("failed");
        expect(about.update.install.error).toMatch(/corrupted/i);
      });
      const persisted = JSON.parse(
        readFileSync(join(badDownload.dataDir ?? "", "update-install.json"), "utf8"),
      ) as { phase: string };
      expect(persisted.phase).toBe("failed");
    } finally {
      badDownload.core.close();
    }
  });
});

describe("b4work update CLI command", () => {
  function captureIo() {
    let stdout = "";
    let stderr = "";
    return {
      io: {
        stdout: (text: string) => {
          stdout += text;
        },
        stderr: (text: string) => {
          stderr += text;
        },
      },
      out: () => stdout,
      err: () => stderr,
    };
  }

  it("documents `b4work update` in plain language and blocks source checkouts without touching the network", async () => {
    const help = helpText("update");
    expect(help).toContain("Check for a newer version of B4Work and install it");
    expect(help).toContain("--check");
    expect(help).toContain("--json");
    expect(help).toContain("GitHub Releases");

    const fakeHome = makeTempDir();
    const fetchCalls = vi.fn<() => Promise<ReleaseFetchResult>>();
    const buf = captureIo();
    const code = await runUpdateCommand({
      dbPath: usualDbPath(fakeHome),
      home: fakeHome,
      releaseDir: null,
      fetchLatestRelease: fetchCalls,
      io: buf.io,
    });
    expect(code).toBe(1);
    expect(fetchCalls).not.toHaveBeenCalled();
    expect(buf.err()).toContain("This is the source code");
    expect(buf.err()).toContain("pnpm install:app");
    expect(buf.err()).toContain("b4work update --check");

    // Also verify the real CLI entrypoint blocks `cli.ts update` in a source checkout
    let exitCode = 0;
    let stderr = "";
    try {
      await execFileAsync(process.execPath, [CLI_ENTRY, "update"], {
        env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, B4WORK_DB_PATH: "" },
      });
    } catch (err) {
      const e = err as { code?: number; stderr?: string };
      exitCode = Number(e.code ?? 1);
      stderr = e.stderr ?? "";
    }
    expect(exitCode).toBe(1);
    expect(stderr).toContain("This is the source code");
    expect(existsSync(join(fakeHome, ".b4work"))).toBe(false);
  });

  it("respects installed-app data boundaries and sudo checks before touching the network", async () => {
    const fakeHome = makeTempDir();
    const customDb = join(fakeHome, "other.sqlite");
    const fetchCalls = vi.fn<() => Promise<ReleaseFetchResult>>();

    const customBuf = captureIo();
    expect(
      await runUpdateCommand({
        dbPath: customDb,
        home: fakeHome,
        releaseDir: join(fakeHome, "release"),
        fetchLatestRelease: fetchCalls,
        io: customBuf.io,
      }),
    ).toBe(1);
    expect(fetchCalls).not.toHaveBeenCalled();
    expect(customBuf.err()).toContain("B4WORK_DB_PATH or --db can't be set here");

    const sudoBuf = captureIo();
    expect(
      await runUpdateCommand({
        dbPath: usualDbPath(fakeHome),
        home: fakeHome,
        releaseDir: join(fakeHome, "release"),
        sudoUser: "alex",
        fetchLatestRelease: fetchCalls,
        io: sudoBuf.io,
      }),
    ).toBe(1);
    expect(fetchCalls).not.toHaveBeenCalled();
    expect(sudoBuf.err()).toContain("without sudo");
  });

  it("checks for updates in `--check` mode (plain text and JSON) and handles offline/rate-limit errors", async () => {
    const fakeHome = makeTempDir();
    const customDb = join(fakeHome, "dev.sqlite");

    const newerBuf = captureIo();
    expect(
      await runUpdateCommand({
        dbPath: customDb,
        home: fakeHome,
        releaseDir: null,
        checkOnly: true,
        currentVersion: "1.8.0",
        defaultRepository: { repository: "example/b4work", source: "git" },
        fetchLatestRelease: async () => ({
          kind: "ok",
          release: {
            tagName: "v1.9.0",
            htmlUrl: "https://github.com/example/b4work/releases/tag/v1.9.0",
            publishedAt: "2027-01-15T10:00:00Z",
            body: "- New things",
            draft: false,
            prerelease: false,
            hasTarballAsset: true,
          },
        }),
        io: newerBuf.io,
      }),
    ).toBe(0);
    expect(newerBuf.out()).toContain("B4Work 1.9.0 is available (you have 1.8.0).");
    expect(newerBuf.out()).toContain("pnpm install:app");

    const jsonBuf = captureIo();
    expect(
      await runUpdateCommand({
        dbPath: usualDbPath(fakeHome),
        home: fakeHome,
        releaseDir: join(fakeHome, "release"),
        checkOnly: true,
        json: true,
        currentVersion: "1.8.0",
        defaultRepository: { repository: "example/b4work", source: "package" },
        fetchLatestRelease: async () => ({
          kind: "ok",
          release: {
            tagName: "v1.9.0",
            htmlUrl: "https://github.com/example/b4work/releases/tag/v1.9.0",
            publishedAt: "2027-01-15T10:00:00Z",
            body: "",
            draft: false,
            prerelease: false,
            hasTarballAsset: true,
          },
        }),
        io: jsonBuf.io,
      }),
    ).toBe(0);
    expect(JSON.parse(jsonBuf.out())).toMatchObject({
      status: "update_available",
      currentVersion: "1.8.0",
      latestVersion: "1.9.0",
      tag: "v1.9.0",
      canInstall: true,
    });

    const rateBuf = captureIo();
    expect(
      await runUpdateCommand({
        dbPath: customDb,
        home: fakeHome,
        releaseDir: null,
        checkOnly: true,
        currentVersion: "1.8.0",
        defaultRepository: { repository: "example/b4work", source: "git" },
        fetchLatestRelease: async () => ({ kind: "rate_limited" }),
        io: rateBuf.io,
      }),
    ).toBe(1);
    expect(rateBuf.err()).toContain("rate limit");
  });

  it("downloads, verifies, installs, cleans up staging, and handles rollback/tampered/custom-repo failures", async () => {
    const fakeHome = makeTempDir();
    const dbPath = usualDbPath(fakeHome);
    const releaseDir = join(fakeHome, "release");
    const installedRelease = {
      kind: "ok" as const,
      release: {
        tagName: "v1.9.0",
        htmlUrl: "https://github.com/example/b4work/releases/tag/v1.9.0",
        publishedAt: "2027-01-15T10:00:00Z",
        body: "- CLI updater",
        draft: false,
        prerelease: false,
        hasTarballAsset: true,
      },
    };

    // 1. Already up to date -> exit 0 without downloading
    const downloadSpy = vi.fn();
    const upToDateBuf = captureIo();
    expect(
      await runUpdateCommand({
        dbPath,
        home: fakeHome,
        releaseDir,
        currentVersion: "1.9.0",
        defaultRepository: { repository: "example/b4work", source: "package" },
        fetchLatestRelease: async () => installedRelease,
        downloadReleaseTarball: downloadSpy,
        io: upToDateBuf.io,
      }),
    ).toBe(0);
    expect(downloadSpy).not.toHaveBeenCalled();
    expect(upToDateBuf.out()).toBe("B4Work 1.9.0 is already up to date.\n");

    // 2. Successful download -> verify -> install -> staging cleaned up
    const seenInvocations: CliUpdateInstallerParams[] = [];
    const okBuf = captureIo();
    expect(
      await runUpdateCommand({
        dbPath,
        home: fakeHome,
        releaseDir,
        currentVersion: "1.8.0",
        defaultRepository: { repository: "example/b4work", source: "package" },
        fetchLatestRelease: async () => installedRelease,
        downloadReleaseTarball: async () => buildValidReleaseTarball("1.9.0"),
        runInstaller: async (params) => {
          seenInvocations.push(params);
          expect(existsSync(params.cliPath)).toBe(true);
          return {
            code: 0,
            stdout: "B4Work 1.9.0 is running at http://127.0.0.1:4310\n",
            stderr: "",
          };
        },
        io: okBuf.io,
      }),
    ).toBe(0);
    expect(seenInvocations).toHaveLength(1);
    expect(existsSync(seenInvocations[0]?.stagingDir ?? "")).toBe(false);
    expect(okBuf.out()).toContain("Updated B4Work from 1.8.0 to 1.9.0.");
    expect(okBuf.out()).toContain("B4Work 1.9.0 is running at http://127.0.0.1:4310");

    // 3. Corrupted tarball is rejected before running the installer
    const installerSpy = vi.fn();
    const badTarBuf = captureIo();
    expect(
      await runUpdateCommand({
        dbPath,
        home: fakeHome,
        releaseDir,
        currentVersion: "1.8.0",
        defaultRepository: { repository: "example/b4work", source: "package" },
        fetchLatestRelease: async () => installedRelease,
        downloadReleaseTarball: async () => Buffer.from("not-a-tarball"),
        runInstaller: installerSpy,
        io: badTarBuf.io,
      }),
    ).toBe(1);
    expect(installerSpy).not.toHaveBeenCalled();
    expect(badTarBuf.err()).toMatch(/corrupted/i);

    // 4. Installer failure surfaces rollback message cleanly
    const failInstallBuf = captureIo();
    expect(
      await runUpdateCommand({
        dbPath,
        home: fakeHome,
        releaseDir,
        currentVersion: "1.8.0",
        defaultRepository: { repository: "example/b4work", source: "package" },
        fetchLatestRelease: async () => installedRelease,
        downloadReleaseTarball: async () => buildValidReleaseTarball("1.9.0"),
        runInstaller: async () => ({
          code: 1,
          stdout: "",
          stderr: "Error: B4Work did not start.\nThe version you had is running again.\n",
        }),
        io: failInstallBuf.io,
      }),
    ).toBe(1);
    expect(failInstallBuf.err()).toContain("The version you had is running again.");

    // 5. Custom repository setting in SQLite is respected read-only and blocks auto-install
    const core = new B4WorkCore(dbPath);
    updateUpdateSettings(core, { repository: "alex/custom-fork" });
    core.close();

    const customRepoBuf = captureIo();
    expect(
      await runUpdateCommand({
        dbPath,
        home: fakeHome,
        releaseDir,
        currentVersion: "1.8.0",
        defaultRepository: { repository: "example/b4work", source: "package" },
        fetchLatestRelease: async (repo) => {
          expect(repo).toBe("alex/custom-fork");
          return {
            kind: "ok",
            release: {
              tagName: "v1.9.0",
              htmlUrl: "https://github.com/alex/custom-fork/releases/tag/v1.9.0",
              publishedAt: null,
              body: "",
              draft: false,
              prerelease: false,
              hasTarballAsset: true,
            },
          };
        },
        downloadReleaseTarball: downloadSpy,
        io: customRepoBuf.io,
      }),
    ).toBe(1);
    expect(downloadSpy).not.toHaveBeenCalled();
    expect(customRepoBuf.err()).toContain("built-in release source");
    expect(customRepoBuf.err()).toContain(
      "npx --yes https://github.com/alex/custom-fork/releases/download/v1.9.0/b4work.tgz install",
    );
  });
});

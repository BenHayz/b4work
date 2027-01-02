import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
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
import {
  type CliUpdateInstallerParams,
  defaultRunUpdateInstaller,
  runUpdateCommand,
} from "../cli-update.ts";
import {
  acquireInstallLock,
  INSTALL_LOCK_BUSY_MESSAGE,
  installLockPath,
  isInstallLocked,
} from "../installLock.ts";
import { usualDbPath } from "../paths.ts";
import {
  createUpdateChecker,
  type DetachedInstallerParams,
  defaultLaunchInstaller,
  type LaunchCommandResult,
  type ReleaseFetchResult,
  STALE_INSTALL_MS,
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
  paxRecords?: Array<[string, string]>;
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

  const makePaxRecord = (key: string, value: string): Buffer => {
    const body = `${key}=${value}\n`;
    const bodyBytes = Buffer.byteLength(body, "utf8");
    let total = bodyBytes + String(bodyBytes).length + 1;
    while (total !== bodyBytes + String(total).length + 1) {
      total = bodyBytes + String(total).length + 1;
    }
    return Buffer.from(`${total} ${body}`, "utf8");
  };

  for (const entry of entries) {
    const paxEntries: Array<[string, string]> = [
      ...(entry.paxRecords ?? []),
      ...(entry.paxPath ? ([["path", entry.paxPath]] as Array<[string, string]>) : []),
    ];
    if (paxEntries.length > 0) {
      const paxBuf = Buffer.concat(paxEntries.map(([k, v]) => makePaxRecord(k, v)));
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

  it("parses POSIX PAX record lengths in UTF-8 bytes when multi-byte characters appear in PAX headers", () => {
    const dest = makeTempDir();
    const utf8Path = "package/web/assets/café-日本語-🎉.js";
    const fileBytes = Buffer.from("export const ok = true;\n", "utf8");
    const tgz = buildTarGz([
      { name: "package/", typeflag: "5" },
      {
        name: "package/package.json",
        content: JSON.stringify({ name: "b4work", version: "1.8.0", type: "module" }),
      },
      { name: "package/b4work.mjs", content: "#!/usr/bin/env node\n", mode: 0o755 },
      { name: "package/lib/cli.js", content: "export {};\n" },
      { name: "package/web/index.html", content: "<!doctype html><html></html>\n" },
      {
        name: "package/web/assets/fallback.js",
        paxRecords: [
          ["uname", "résumé-開発者"],
          ["path", utf8Path],
          ["size", String(fileBytes.length)],
        ],
        content: fileBytes,
      },
    ]);
    const extracted = extractReleaseTarball(tgz, dest, "1.8.0");
    expect(extracted.fileCount).toBe(5);
    expect(readFileSync(join(extracted.releaseDir, "web/assets/café-日本語-🎉.js"), "utf8")).toBe(
      "export const ok = true;\n",
    );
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

  it("blocks concurrent install-update requests synchronously before async checkNow completes and resets on early failure", async () => {
    const dir = makeTempDir();
    const dataDir = join(dir, "data");
    const core = new B4WorkCore(":memory:");
    const pendingFetches: Array<(value: ReleaseFetchResult) => void> = [];
    let downloadCalls = 0;
    const launched: DetachedInstallerParams[] = [];

    const checker = createUpdateChecker(core, {
      currentVersion: "1.7.0",
      dataDir,
      defaultRepository: { repository: "example/b4work", source: "package" },
      selfInstallSupport: { supported: true, reason: null },
      fetchLatestRelease: () =>
        new Promise<ReleaseFetchResult>((resolvePromise) => {
          pendingFetches.push(resolvePromise);
        }),
      downloadReleaseTarball: async () => {
        downloadCalls += 1;
        return buildValidReleaseTarball("1.8.0");
      },
      launchInstaller: (params) => {
        launched.push(params);
      },
    });
    const app = createApp(core, {
      authToken: AUTH_TOKEN,
      agentToken: AGENT_TOKEN,
      updateChecker: checker,
    });
    const postInstall = () =>
      app.request("http://127.0.0.1:4310/api/about/install-update", {
        method: "POST",
        headers: {
          host: "127.0.0.1:4310",
          authorization: `Bearer ${AUTH_TOKEN}`,
          "content-type": "application/json",
        },
        body: "{}",
      });

    try {
      // 1. Two concurrent requests while state is "idle" (uncached) -> second fails 409 immediately
      const firstReq = postInstall();
      const secondRes = await postInstall();
      expect(secondRes.status).toBe(409);
      expect(pendingFetches).toHaveLength(1);

      // Resolve first fetch as up_to_date -> first fails 422 and MUST reset installInFlight!
      pendingFetches.shift()?.({
        kind: "ok",
        release: {
          tagName: "v1.7.0",
          htmlUrl: "https://github.com/example/b4work/releases/tag/v1.7.0",
          publishedAt: null,
          body: "",
          draft: false,
          prerelease: false,
          hasTarballAsset: true,
        },
      });
      const firstRes = await firstReq;
      expect(firstRes.status).toBe(422);

      // 2. Subsequent concurrent pair when newer release IS available -> only one succeeds
      const reqA = postInstall();
      const resB = await postInstall();
      expect(resB.status).toBe(409);
      expect(pendingFetches).toHaveLength(1);

      pendingFetches.shift()?.({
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
      });
      const resA = await reqA;
      expect(resA.status).toBe(200);

      await vi.waitFor(() => {
        expect(launched).toHaveLength(1);
      });
      expect(downloadCalls).toBe(1);
    } finally {
      core.close();
    }
  });

  it("refuses in-app installUpdate when install.lock is held and preserves live/locked staging dirs on startup", async () => {
    const dir = makeTempDir();
    const dataDir = join(dir, "data");
    const stagingRoot = join(dataDir, "updates");
    const freshStaging = join(stagingRoot, "v1.8.0-fresh");
    const staleStaging = join(stagingRoot, "v1.7.9-stale");
    mkdirSync(freshStaging, { recursive: true });
    mkdirSync(staleStaging, { recursive: true });
    const oldDate = new Date(Date.now() - STALE_INSTALL_MS - 60_000);
    utimesSync(staleStaging, oldDate, oldDate);

    const core = new B4WorkCore(":memory:");
    const downloadSpy = vi.fn(async () => buildValidReleaseTarball("1.8.0"));
    const shutdown = new AbortController();
    const checker = createUpdateChecker(core, {
      currentVersion: "1.7.0",
      dataDir,
      defaultRepository: { repository: "example/b4work", source: "package" },
      selfInstallSupport: { supported: true, reason: null },
      fetchLatestRelease: async () => ({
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
      }),
      downloadReleaseTarball: downloadSpy,
      shutdownSignal: shutdown.signal,
    });

    try {
      // While install.lock is held:
      // 1. start() must NOT delete EITHER fresh or stale staging dirs
      // 2. installUpdate() must reject with CONFLICT without downloading
      const lock = acquireInstallLock(dataDir, { source: "cli-install" });
      expect(lock).not.toBeNull();
      try {
        checker.start();
        expect(existsSync(freshStaging)).toBe(true);
        expect(existsSync(staleStaging)).toBe(true);

        await expect(checker.installUpdate()).rejects.toThrow(/already in progress/i);
        expect(downloadSpy).not.toHaveBeenCalled();
      } finally {
        lock?.release();
      }

      // After install.lock is released, start() prunes ONLY stale staging dirs (> STALE_INSTALL_MS)
      // and NEVER wipes a fresh live staging dir
      const checker2 = createUpdateChecker(core, {
        currentVersion: "1.8.0",
        dataDir,
        defaultRepository: { repository: "example/b4work", source: "package" },
        selfInstallSupport: { supported: true, reason: null },
        shutdownSignal: shutdown.signal,
      });
      checker2.start();
      expect(existsSync(freshStaging)).toBe(true);
      expect(existsSync(staleStaging)).toBe(false);
    } finally {
      shutdown.abort();
      core.close();
    }
  });
});

describe("defaultLaunchInstaller service-manager safety", () => {
  function makeParams() {
    const root = makeTempDir();
    const dataDir = join(root, "data");
    const stagingDir = join(dataDir, "updates", "v1.8.0-test");
    const releaseDir = join(stagingDir, "package");
    mkdirSync(releaseDir, { recursive: true });
    writeFileSync(join(releaseDir, "b4work.mjs"), "#!/usr/bin/env node\n");
    return {
      root,
      params: {
        releaseDir,
        stagingDir,
        statusFilePath: join(dataDir, "update-install.json"),
        dataDir,
        fromVersion: "1.7.0",
        targetVersion: "1.8.0",
      } satisfies DetachedInstallerParams,
    };
  }

  it("polls launchctl print after bootout on macOS before calling launchctl bootstrap", async () => {
    const { params } = makeParams();
    const calls: string[] = [];
    const sleeps: number[] = [];
    let printChecks = 0;
    const spawnDetached = vi.fn();

    await defaultLaunchInstaller(params, {
      platform: "darwin",
      uid: 501,
      home: "/Users/alex",
      env: { PATH: "/usr/bin:/bin" },
      nodePath: "/usr/local/bin/node",
      run(command, args): LaunchCommandResult {
        const line = [command, ...args].join(" ");
        calls.push(line);
        if (command === "launchctl" && args[0] === "print") {
          printChecks += 1;
          // Still loaded on first 2 checks, unloaded on 3rd
          return { status: printChecks <= 2 ? 0 : 113 };
        }
        return { status: 0 };
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      spawnDetached,
    });

    expect(calls).toEqual([
      "launchctl bootout gui/501/com.b4work.updater",
      "launchctl print gui/501/com.b4work.updater",
      "launchctl print gui/501/com.b4work.updater",
      "launchctl print gui/501/com.b4work.updater",
      `launchctl bootstrap gui/501 ${join(params.stagingDir, "com.b4work.updater.plist")}`,
    ]);
    expect(sleeps).toEqual([100, 100]);
    expect(spawnDetached).not.toHaveBeenCalled();

    // Verify generated runner script parses cleanly and job JSON includes lockPath
    const job = JSON.parse(readFileSync(join(params.stagingDir, "install-job.json"), "utf8")) as {
      lockPath?: string;
    };
    expect(job.lockPath).toBe(installLockPath(params.dataDir));
    await execFileAsync(process.execPath, ["--check", join(params.stagingDir, "run-install.mjs")]);
  });

  it("throws a clear error instead of falling back to spawn(detached) when launchctl bootstrap fails on launchd-managed macOS", async () => {
    const { params } = makeParams();
    const spawnDetached = vi.fn();

    await expect(
      defaultLaunchInstaller(params, {
        platform: "darwin",
        uid: 501,
        home: "/Users/alex",
        env: { PATH: "/usr/bin:/bin", XPC_SERVICE_NAME: "com.b4work.daemon" },
        nodePath: "/usr/local/bin/node",
        run(command, args): LaunchCommandResult {
          if (command === "launchctl" && args[0] === "print") return { status: 113 };
          if (command === "launchctl" && args[0] === "bootstrap") {
            return { status: 5, stderr: "Bootstrap failed: 5: Input/output error" };
          }
          return { status: 0 };
        },
        sleep: async () => {},
        spawnDetached,
      }),
    ).rejects.toThrow(/macOS background updater.*Bootstrap failed.*still running.*b4work update/i);

    expect(spawnDetached).not.toHaveBeenCalled();
  });

  it("throws a clear error instead of falling back to spawn(detached) when systemd-run fails on systemd-managed Linux", async () => {
    const { params } = makeParams();
    const spawnDetached = vi.fn();

    // Case 1: INVOCATION_ID present (running inside a systemd service cgroup)
    await expect(
      defaultLaunchInstaller(params, {
        platform: "linux",
        home: "/home/alex",
        env: { INVOCATION_ID: "abc123" },
        nodePath: "/usr/bin/node",
        run(command): LaunchCommandResult {
          if (command === "systemd-run") {
            return { status: 1, stderr: "Failed to connect to bus: Permission denied" };
          }
          return { status: 1 };
        },
        spawnDetached,
      }),
    ).rejects.toThrow(
      /Linux background updater.*Failed to connect to bus.*still running.*b4work update/i,
    );
    expect(spawnDetached).not.toHaveBeenCalled();

    // Case 2: b4work.service active/registered under user systemd
    await expect(
      defaultLaunchInstaller(params, {
        platform: "linux",
        home: "/home/alex",
        env: {},
        nodePath: "/usr/bin/node",
        existsSync: (p) => p.endsWith("b4work.service"),
        run(command, args): LaunchCommandResult {
          if (command === "systemd-run") return { status: 1, stderr: "Transient unit refused" };
          if (command === "systemctl" && args[1] === "show-environment") return { status: 0 };
          return { status: 1 };
        },
        spawnDetached,
      }),
    ).rejects.toThrow(/Linux background updater.*Transient unit refused.*b4work update/i);
    expect(spawnDetached).not.toHaveBeenCalled();
  });

  it("still falls back to spawn(detached) on Windows and unmanaged foreground environments", async () => {
    // 1. Windows
    const win = makeParams();
    const winSpawn = vi.fn();
    await defaultLaunchInstaller(win.params, {
      platform: "win32",
      home: "C:\\Users\\alex",
      env: {},
      nodePath: "C:\\Program Files\\nodejs\\node.exe",
      spawnDetached: winSpawn,
    });
    expect(winSpawn).toHaveBeenCalledTimes(1);

    // 2. Linux without systemd
    const linux = makeParams();
    const linuxSpawn = vi.fn();
    await defaultLaunchInstaller(linux.params, {
      platform: "linux",
      home: "/home/alex",
      env: {},
      nodePath: "/usr/bin/node",
      existsSync: () => false,
      run: () => ({ status: 1, stderr: "No systemd" }),
      spawnDetached: linuxSpawn,
    });
    expect(linuxSpawn).toHaveBeenCalledTimes(1);

    // 3. Unmanaged foreground macOS (no launchd daemon registered or running)
    const mac = makeParams();
    const macSpawn = vi.fn();
    await defaultLaunchInstaller(mac.params, {
      platform: "darwin",
      uid: 501,
      home: "/Users/alex",
      env: { PATH: "/usr/bin:/bin" },
      nodePath: "/usr/local/bin/node",
      existsSync: () => false,
      run: () => ({ status: 113, stderr: "Could not find service" }),
      sleep: async () => {},
      spawnDetached: macSpawn,
    });
    expect(macSpawn).toHaveBeenCalledTimes(1);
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

    // `cli.ts update --check` MUST work in a source checkout without touching ~/.b4work
    const stubDir = makeTempDir();
    const fetchStubPath = join(stubDir, "fetch-stub.mjs");
    writeFileSync(
      fetchStubPath,
      `globalThis.fetch = async () => new Response(JSON.stringify({
        tag_name: "v9.9.9",
        html_url: "https://github.com/example/b4work/releases/tag/v9.9.9",
        published_at: "2027-01-01T00:00:00Z",
        body: "New release",
        draft: false,
        prerelease: false,
        assets: [{ name: "b4work.tgz", browser_download_url: "https://github.com/example/b4work/releases/download/v9.9.9/b4work.tgz" }],
      }), { status: 200, headers: { "content-type": "application/json" } });\n`,
      "utf8",
    );
    const { stdout: checkStdout } = await execFileAsync(
      process.execPath,
      ["--import", pathToFileURL(fetchStubPath).href, CLI_ENTRY, "update", "--check", "--json"],
      {
        env: {
          ...process.env,
          HOME: fakeHome,
          USERPROFILE: fakeHome,
          B4WORK_DB_PATH: "",
          B4WORK_UPDATE_REPO: "example/b4work",
        },
      },
    );
    expect(JSON.parse(checkStdout)).toMatchObject({
      status: "update_available",
      latestVersion: "9.9.9",
      canInstall: false,
    });
    expect(existsSync(join(fakeHome, ".b4work"))).toBe(false);

    // Explicit `--db ~/.b4work/state.sqlite` without `--installed` is still blocked in a source checkout
    let explicitBlocked = "";
    try {
      await execFileAsync(
        process.execPath,
        [CLI_ENTRY, "update", "--check", "--db", usualDbPath(fakeHome)],
        { env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, B4WORK_DB_PATH: "" } },
      );
    } catch (err) {
      explicitBlocked = (err as { stderr?: string }).stderr ?? "";
    }
    expect(explicitBlocked).toContain("source checkout");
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

  it("refuses `b4work update` before touching the network when install.lock is held, and holds the lock during updates", async () => {
    const fakeHome = makeTempDir();
    const dbPath = usualDbPath(fakeHome);
    const dataDir = join(fakeHome, ".b4work");
    const releaseDir = join(fakeHome, "release");
    const fetchSpy = vi.fn<() => Promise<ReleaseFetchResult>>();

    const lock = acquireInstallLock(dataDir, { source: "other-installer" });
    expect(lock).not.toBeNull();
    try {
      const blockedBuf = captureIo();
      const code = await runUpdateCommand({
        dbPath,
        home: fakeHome,
        releaseDir,
        currentVersion: "1.8.0",
        defaultRepository: { repository: "example/b4work", source: "package" },
        fetchLatestRelease: fetchSpy,
        io: blockedBuf.io,
      });
      expect(code).toBe(1);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(blockedBuf.err()).toContain(INSTALL_LOCK_BUSY_MESSAGE);
    } finally {
      lock?.release();
    }

    // While runInstaller executes, install.lock is held and lockToken is passed; released afterward
    let lockedDuringInstall = false;
    let receivedToken: string | undefined;
    const okBuf = captureIo();
    const code = await runUpdateCommand({
      dbPath,
      home: fakeHome,
      releaseDir,
      currentVersion: "1.8.0",
      defaultRepository: { repository: "example/b4work", source: "package" },
      fetchLatestRelease: async () => ({
        kind: "ok",
        release: {
          tagName: "v1.9.0",
          htmlUrl: "https://github.com/example/b4work/releases/tag/v1.9.0",
          publishedAt: null,
          body: "",
          draft: false,
          prerelease: false,
          hasTarballAsset: true,
        },
      }),
      downloadReleaseTarball: async () => buildValidReleaseTarball("1.9.0"),
      runInstaller: async (params) => {
        lockedDuringInstall = isInstallLocked(dataDir);
        receivedToken = params.lockToken;
        return {
          code: 0,
          stdout: "B4Work 1.9.0 is running at http://127.0.0.1:4310\n",
          stderr: "",
        };
      },
      io: okBuf.io,
    });
    expect(code).toBe(0);
    expect(lockedDuringInstall).toBe(true);
    expect(typeof receivedToken).toBe("string");
    expect(receivedToken?.length).toBeGreaterThan(10);
    expect(isInstallLocked(dataDir)).toBe(false);
  });

  it("defaultRunUpdateInstaller returns immediately when already aborted without spawning", async () => {
    const dir = makeTempDir();
    const abort = new AbortController();
    abort.abort(new Error("Cancelled."));
    const result = await defaultRunUpdateInstaller({
      nodePath: process.execPath,
      cliPath: join(dir, "nonexistent.mjs"),
      stagingDir: dir,
      targetVersion: "1.9.0",
      signal: abort.signal,
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toBe("Cancelled.");
  });

  it.skipIf(process.platform === "win32")(
    "waits for child installer rollback to exit before deleting stagingDir on Ctrl-C, timeout, or SIGKILL escalation",
    async () => {
      // 1. Ctrl-C (AbortSignal): child traps SIGTERM, takes 120ms to roll back, checks stagingDir still exists
      const fakeHome = makeTempDir();
      const dbPath = usualDbPath(fakeHome);
      const dataDir = join(fakeHome, ".b4work");
      const markerPath = join(fakeHome, "rollback-marker.json");
      const abort = new AbortController();

      const childRollbackScript = `#!/usr/bin/env node
import { existsSync, writeFileSync } from "node:fs";
const marker = ${JSON.stringify(markerPath)};
process.on("SIGTERM", () => {
  setTimeout(() => {
    writeFileSync(marker, JSON.stringify({
      stagingExistedAtRollbackEnd: existsSync(process.cwd()),
      hasLockToken: Boolean(process.env.B4WORK_INSTALL_LOCK_TOKEN),
    }));
    process.stderr.write("Error: Cancelled.\\nThe version you had is running again.\\n");
    process.exit(1);
  }, 120);
});
process.stdout.write("READY\\n");
setInterval(() => {}, 1000);
`;
      const customTarball = buildTarGz([
        { name: "package/", typeflag: "5" },
        {
          name: "package/package.json",
          content: JSON.stringify({ name: "b4work", version: "1.9.0", type: "module" }),
        },
        { name: "package/b4work.mjs", content: childRollbackScript, mode: 0o755 },
        { name: "package/lib/cli.js", content: "export {};\n" },
        { name: "package/web/index.html", content: "<!doctype html><html></html>\n" },
      ]);

      let capturedStagingDir = "";
      const cancelBuf = captureIo();
      const cancelCode = await runUpdateCommand({
        dbPath,
        home: fakeHome,
        releaseDir: join(fakeHome, "release"),
        currentVersion: "1.8.0",
        defaultRepository: { repository: "example/b4work", source: "package" },
        fetchLatestRelease: async () => ({
          kind: "ok",
          release: {
            tagName: "v1.9.0",
            htmlUrl: "https://github.com/example/b4work/releases/tag/v1.9.0",
            publishedAt: null,
            body: "",
            draft: false,
            prerelease: false,
            hasTarballAsset: true,
          },
        }),
        downloadReleaseTarball: async () => customTarball,
        signal: abort.signal,
        runInstaller: async (params) => {
          capturedStagingDir = params.stagingDir;
          setTimeout(() => abort.abort(new Error("Cancelled.")), 80);
          return defaultRunUpdateInstaller({ ...params, killGraceMs: 2_000 });
        },
        io: cancelBuf.io,
      });

      expect(cancelCode).toBe(1);
      expect(cancelBuf.err()).toContain("The version you had is running again.");
      expect(existsSync(markerPath)).toBe(true);
      const marker = JSON.parse(readFileSync(markerPath, "utf8")) as {
        stagingExistedAtRollbackEnd: boolean;
        hasLockToken: boolean;
      };
      expect(marker.stagingExistedAtRollbackEnd).toBe(true);
      expect(marker.hasLockToken).toBe(true);
      expect(existsSync(capturedStagingDir)).toBe(false);
      expect(isInstallLocked(dataDir)).toBe(false);

      // 2. Timeout waits for child's SIGTERM rollback before resolving
      const timeoutDir = makeTempDir();
      const timeoutMarker = join(timeoutDir, "timeout-rollback.txt");
      const timeoutScript = join(timeoutDir, "child.mjs");
      writeFileSync(
        timeoutScript,
        `import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => {
  setTimeout(() => {
    writeFileSync(${JSON.stringify(timeoutMarker)}, "rolled-back");
    process.stderr.write("The version you had is running again.\\n");
    process.exit(1);
  }, 80);
});
setInterval(() => {}, 1000);
`,
      );
      const timeoutRes = await defaultRunUpdateInstaller({
        nodePath: process.execPath,
        cliPath: timeoutScript,
        stagingDir: timeoutDir,
        targetVersion: "1.9.0",
        timeoutMs: 80,
        killGraceMs: 2_000,
      });
      expect(timeoutRes.code).toBe(1);
      expect(existsSync(timeoutMarker)).toBe(true);
      expect(timeoutRes.stderr).toContain("timed out");
      expect(timeoutRes.stderr).toContain("The version you had is running again.");

      // 3. Stubborn child ignoring SIGTERM gets escalated to SIGKILL after killGraceMs
      const stuckDir = makeTempDir();
      const stuckScript = join(stuckDir, "stuck.mjs");
      writeFileSync(
        stuckScript,
        `process.on("SIGTERM", () => {});
setInterval(() => {}, 1000);
`,
      );
      const startMs = Date.now();
      const stuckRes = await defaultRunUpdateInstaller({
        nodePath: process.execPath,
        cliPath: stuckScript,
        stagingDir: stuckDir,
        targetVersion: "1.9.0",
        timeoutMs: 60,
        killGraceMs: 120,
      });
      const elapsedMs = Date.now() - startMs;
      expect(stuckRes.code).toBe(1);
      expect(stuckRes.stderr).toContain("timed out");
      expect(elapsedMs).toBeGreaterThanOrEqual(150);
      expect(elapsedMs).toBeLessThan(2_000);
    },
  );
});

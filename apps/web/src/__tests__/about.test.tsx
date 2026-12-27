// @vitest-environment happy-dom
import { useQuery } from "@tanstack/react-query";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { registerUnloadBlocker } from "../lib/beforeUnload.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { configureAppUpdateForTests } from "../lib/useAppUpdate.ts";
import { AboutSettings } from "../settings/AboutSettings.tsx";
import { AppShell } from "../shell/AppShell.tsx";
import { TODAY } from "./fixtures.tsx";
import { type RealServer, startServer } from "./realServer.ts";
import { showAt } from "./showAt.tsx";

function AboutInShell() {
  const { data } = useQuery({
    queryKey: queryKeys.bootstrap(TODAY),
    queryFn: () => api.getBootstrap(TODAY),
  });
  if (!data) return null;
  return (
    <AppShell
      bootstrap={data}
      syncStatus="connected"
      onRetryBootstrap={() => {}}
      onOpenItem={() => {}}
      onCloseItem={() => {}}
      focusWindowOpen={false}
      onOpenFocusWindow={() => {}}
      onCloseFocusWindow={() => {}}
    >
      <AboutSettings />
    </AppShell>
  );
}

describe("Settings About: changelog, 1-click updates, and sidebar card", () => {
  let server: RealServer;
  let reloadSpy: ReturnType<typeof vi.fn<() => void>>;

  beforeEach(async () => {
    localStorage.clear();
    reloadSpy = vi.fn<() => void>();
    configureAppUpdateForTests({ onReload: reloadSpy });
    server = await startServer();
    await api.completeOnboarding({ presetId: "custom", seedStarterSpaces: false });
  });

  afterEach(async () => {
    cleanup();
    localStorage.clear();
    configureAppUpdateForTests();
    await server.stop();
  });

  it("shows bundled changelog entries, checks for updates, and renders 1-click update actions in Settings and Sidebar", async () => {
    server.setLatestRelease({
      kind: "ok",
      release: {
        tagName: "v9.9.0",
        htmlUrl: "https://github.com/example/b4work/releases/tag/v9.9.0",
        publishedAt: "2027-02-01T12:00:00Z",
        body: "- New calm 1-click updater",
        draft: false,
        prerelease: false,
        hasTarballAsset: true,
      },
    });

    showAt("/settings/about", <AboutInShell />);
    await screen.findByRole("heading", { name: "What's new" });
    expect(
      screen
        .getByRole("switch", { name: "Check for updates automatically" })
        .getAttribute("aria-checked"),
    ).toBe("false");

    // Clicking Check for updates fetches the release and surfaces inline release notes + 1-click buttons
    fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
    await screen.findByText("B4Work 9.9.0 is available");
    await screen.findByText("New calm 1-click updater");
    expect(screen.getByRole("button", { name: "Update to v9.9.0" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open release" }).getAttribute("href")).toBe(
      "https://github.com/example/b4work/releases/tag/v9.9.0",
    );

    // Sidebar surfaces the compact update card with direct Update now + Notes + Dismiss
    const sidebarLink = await screen.findByRole("link", { name: "Update available · v9.9.0" });
    expect(sidebarLink).toBeTruthy();
    expect(screen.getByRole("button", { name: "Update now" })).toBeTruthy();

    // Dismissing the sidebar card hides it without hiding the Settings card notice
    fireEvent.click(screen.getByRole("button", { name: "Dismiss update v9.9.0" }));
    await waitFor(() => {
      expect(screen.queryByRole("link", { name: "Update available · v9.9.0" })).toBeNull();
    });
    expect(screen.getByText("B4Work 9.9.0 is available")).toBeTruthy();
  });

  it("runs a 1-click update, surfaces errors with Retry, and reloads once a newer daemon answers", async () => {
    server.setLatestRelease({
      kind: "ok",
      release: {
        tagName: "v9.9.0",
        htmlUrl: "https://github.com/example/b4work/releases/tag/v9.9.0",
        publishedAt: "2027-02-01T12:00:00Z",
        body: "- Faster workspace",
        draft: false,
        prerelease: false,
        hasTarballAsset: true,
      },
    });

    // First attempt fails download so we verify inline error + Retry
    let failFirst = true;
    let launchedVersion: string | null = null;
    server.configureUpdateInstall({
      downloadTarball: async ({ onProgress }) => {
        if (failFirst) {
          failFirst = false;
          throw new Error("Could not download the release from GitHub.");
        }
        onProgress(55);
        return server.makeReleaseTarball("9.9.0");
      },
      launchInstaller: async ({ targetVersion }) => {
        launchedVersion = targetVersion;
      },
    });

    showAt("/settings/about", <AboutInShell />);
    await screen.findByRole("heading", { name: "What's new" });
    fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
    await screen.findByText("B4Work 9.9.0 is available");

    fireEvent.click(screen.getByRole("button", { name: "Update to v9.9.0" }));
    await screen.findByText("Update did not finish");
    expect(screen.getByText("Could not download the release from GitHub.")).toBeTruthy();

    // Retry succeeds and hands off to the detached installer
    fireEvent.click(screen.getAllByRole("button", { name: "Retry update" })[0] as HTMLElement);
    await waitFor(() => {
      expect(launchedVersion).toBe("9.9.0");
    });
    await screen.findByRole("progressbar", { name: "Update progress" });

    // Simulate the upgraded daemon answering /api/about with version 9.9.0 while an unsaved draft exists
    const removeBlocker = registerUnloadBlocker(() => true);
    server.answerInstead = (request) => {
      if (request !== "GET /api/about") return undefined;
      return new Response(
        JSON.stringify({
          version: "9.9.0",
          dataDir: "/tmp/b4work",
          changelog: [],
          update: {
            state: "up_to_date",
            currentVersion: "9.9.0",
            repository: "example/b4work",
            repositorySource: "package",
            autoCheck: false,
            checkedAt: null,
            latestVersion: null,
            tag: null,
            releaseUrl: null,
            publishedAt: null,
            notesMd: null,
            installCommand: null,
            message: null,
            install: {
              supported: true,
              unsupportedReason: null,
              phase: "idle",
              targetVersion: null,
              progressPercent: null,
              error: null,
              updatedAt: null,
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    // With an unsaved draft active, B4Work waits and offers an explicit Reload button instead of dropping work
    await screen.findByText("B4Work v9.9.0 is ready");
    expect(reloadSpy).not.toHaveBeenCalled();

    removeBlocker();
    fireEvent.click(screen.getByRole("button", { name: "Reload to v9.9.0" }));
    expect(reloadSpy).toHaveBeenCalledTimes(1);
  });

  it("shows a quiet post-update toast when B4Work has upgraded since the last visit", async () => {
    window.localStorage.setItem("b4work-seen-version", "1.0.0");
    showAt("/settings/about", <AboutInShell />);
    await screen.findByText(/Updated to B4Work v\d/);
    expect(await screen.findByRole("button", { name: "What's new" })).toBeTruthy();
  });

  it("lets the user toggle automatic checks and disables 1-click install on a custom repository", async () => {
    server.setLatestRelease({
      kind: "ok",
      release: {
        tagName: "v9.9.0",
        htmlUrl: "https://github.com/alex/b4work-fork/releases/tag/v9.9.0",
        publishedAt: null,
        body: "- Fork build",
        draft: false,
        prerelease: false,
        hasTarballAsset: true,
      },
    });

    showAt("/settings/about", <AboutInShell />);
    const autoSwitch = await screen.findByRole("switch", {
      name: "Check for updates automatically",
    });
    fireEvent.click(autoSwitch);
    await waitFor(() => {
      expect(autoSwitch.getAttribute("aria-checked")).toBe("true");
    });

    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    const repoInput = screen.getByLabelText("GitHub release repository");
    fireEvent.change(repoInput, { target: { value: "not a repo" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("alert");

    fireEvent.change(repoInput, { target: { value: "alex/b4work-fork" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("alex/b4work-fork");

    // Checking on the custom repository shows the terminal command instead of a 1-click Update button
    fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
    await screen.findByText("B4Work 9.9.0 is available");
    expect(screen.queryByRole("button", { name: "Update now" })).toBeNull();
    expect(screen.getByRole("button", { name: "Copy update command" })).toBeTruthy();
  });
});

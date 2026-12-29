import type {
  AboutPayload,
  UpdateInstallPhase,
  UpdateInstallState,
  UpdateStatus,
} from "@b4work/contracts";
import { isNewerVersion } from "@b4work/contracts/updates";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { api } from "./api.ts";
import { hasUnloadBlocker } from "./beforeUnload.ts";
import { queryKeys } from "./queryKeys.ts";
import { pushToast } from "./toast.tsx";

const DISMISSED_KEY = "b4work-dismissed-update";
const SEEN_VERSION_KEY = "b4work-seen-version";
const INSTALL_POLL_MS = 600;

const listeners = new Set<() => void>();

function readStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore when storage is unavailable
  }
}

let dismissed = readStorage(DISMISSED_KEY);
let awaitingRestart = false;
let installStartedAt = 0;
let initialKnownVersion: string | null = null;
let pendingReloadVersion: string | null = null;
let reloadTriggered = false;
let reloadHandler: () => void = () => window.location.reload();

function notifyListeners(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function dismissVersion(version: string): void {
  dismissed = version;
  writeStorage(DISMISSED_KEY, version);
  notifyListeners();
}

function clearDismissed(): void {
  dismissed = null;
  try {
    window.localStorage.removeItem(DISMISSED_KEY);
  } catch {
    // Ignore when storage is unavailable
  }
  notifyListeners();
}

function setAwaitingRestart(next: boolean): void {
  if (awaitingRestart === next) return;
  awaitingRestart = next;
  notifyListeners();
}

/** Records the initial daemon version observed on first connect so later upgrades are detected. */
export function recordInitialAppVersion(version: string): void {
  if (initialKnownVersion === null && version) {
    initialKnownVersion = version;
  }
}

/** Defers reloading to `version` and surfaces the manual reload banner across all mounted hooks. */
export function deferAppReload(version: string): void {
  const changed = pendingReloadVersion !== version || awaitingRestart;
  awaitingRestart = false;
  pendingReloadVersion = version;
  if (changed) notifyListeners();
}

/** Currently deferred target version waiting for an explicit user reload, if any. */
export function getPendingReloadVersion(): string | null {
  return pendingReloadVersion;
}

/** Overrides the page reload callback and resets module state in unit tests. */
export function configureAppUpdateForTests(options?: { onReload?: () => void }): void {
  awaitingRestart = false;
  installStartedAt = 0;
  initialKnownVersion = null;
  pendingReloadVersion = null;
  reloadTriggered = false;
  dismissed = readStorage(DISMISSED_KEY);
  reloadHandler = options?.onReload ?? (() => window.location.reload());
  notifyListeners();
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key !== DISMISSED_KEY) return;
    dismissed = readStorage(DISMISSED_KEY);
    notifyListeners();
  });
}

export function isInstallInProgress(phase: UpdateInstallPhase | undefined): boolean {
  return (
    phase === "downloading" ||
    phase === "extracting" ||
    phase === "installing" ||
    phase === "restarting"
  );
}

export function describeInstallPhase(install: UpdateInstallState): string {
  const version = install.targetVersion ? `v${install.targetVersion}` : "update";
  if (install.phase === "downloading") {
    return install.progressPercent !== null
      ? `Downloading ${version} (${install.progressPercent}%)…`
      : `Downloading ${version}…`;
  }
  if (install.phase === "extracting") return `Verifying ${version}…`;
  if (install.phase === "installing") return `Installing ${version}…`;
  if (install.phase === "restarting") return "Restarting B4Work…";
  if (install.phase === "failed") {
    return install.error ?? "Update failed. Your previous version is still running.";
  }
  return "";
}

/**
 * Shared hook for `/api/about`, 1-click update installation, restart polling, automatic reload
 * when a newer daemon answers, and the sidebar update prompt.
 */
export function useAppUpdate() {
  const queryClient = useQueryClient();
  const isWaitingForRestart = useSyncExternalStore(subscribe, () => awaitingRestart);
  const dismissedVersion = useSyncExternalStore(subscribe, () => dismissed);
  const sharedPendingReloadVersion = useSyncExternalStore(subscribe, () => pendingReloadVersion);

  const setUpdateInCache = useCallback(
    (update: UpdateStatus) => {
      queryClient.setQueryData<AboutPayload>(queryKeys.about(), (prev) =>
        prev ? { ...prev, update } : prev,
      );
    },
    [queryClient],
  );

  const query = useQuery<AboutPayload>({
    queryKey: queryKeys.about(),
    queryFn: () => api.getAbout(),
    staleTime: 10 * 60_000,
    refetchOnWindowFocus: false,
    retry: false,
    refetchInterval: (q) => {
      const phase = q.state.data?.update.install.phase;
      if (isInstallInProgress(phase) || awaitingRestart) return INSTALL_POLL_MS;
      return false;
    },
    refetchIntervalInBackground: true,
  });

  const data = query.data;
  const update = data?.update ?? null;
  const install = update?.install ?? null;

  useEffect(() => {
    if (!data) return;
    if (initialKnownVersion === null) {
      initialKnownVersion = data.version;
      return;
    }
    if (data.version !== initialKnownVersion) {
      setAwaitingRestart(false);
      if (reloadTriggered || pendingReloadVersion === data.version) return;
      if (hasUnloadBlocker()) {
        deferAppReload(data.version);
      } else {
        reloadTriggered = true;
        reloadHandler();
      }
      return;
    }
    if (install && awaitingRestart) {
      if (install.phase === "failed") {
        setAwaitingRestart(false);
      } else if (
        install.phase === "idle" &&
        !query.isError &&
        query.dataUpdatedAt > installStartedAt + INSTALL_POLL_MS
      ) {
        setAwaitingRestart(false);
      }
    }
  }, [data, install, query.isError, query.dataUpdatedAt]);

  const checkForUpdates = useMutation({
    mutationFn: () => api.checkForUpdates(),
    onSuccess: ({ update: next }) => {
      setUpdateInCache(next);
      if (
        next.state === "update_available" &&
        next.latestVersion &&
        dismissed === next.latestVersion
      ) {
        clearDismissed();
      }
    },
  });

  const installUpdate = useMutation({
    mutationFn: () => api.installUpdate(),
    onSuccess: ({ update: next }) => {
      clearDismissed();
      installStartedAt = Date.now();
      setAwaitingRestart(true);
      setUpdateInCache(next);
    },
  });

  const isInstalling =
    installUpdate.isPending || isInstallInProgress(install?.phase) || isWaitingForRestart;

  const availableVersion =
    update?.state === "update_available" &&
    update.latestVersion &&
    (isInstalling || update.latestVersion !== dismissedVersion)
      ? update.latestVersion
      : null;

  const dismiss = useCallback(() => {
    const version = update?.latestVersion ?? install?.targetVersion;
    if (version && !isInstalling) dismissVersion(version);
  }, [update?.latestVersion, install?.targetVersion, isInstalling]);

  const reloadNow = useCallback(() => {
    reloadTriggered = true;
    reloadHandler();
  }, []);

  const installPhaseLabel = install
    ? isInstalling && install.phase === "idle"
      ? "Restarting B4Work…"
      : describeInstallPhase(install)
    : isInstalling
      ? "Updating B4Work…"
      : "";

  return {
    data,
    update,
    install,
    changelog: data?.changelog ?? [],
    version: data?.version ?? null,
    availableVersion,
    isInstalling,
    installPhaseLabel,
    pendingReloadVersion: sharedPendingReloadVersion,
    checkForUpdates,
    installUpdate,
    dismiss,
    reloadNow,
    setUpdateInCache,
  };
}

/** Shows a quiet one-time toast when B4Work has upgraded to a newer version since last visit. */
export function usePostUpdateToast(currentVersion: string | null): void {
  const navigate = useNavigate();
  const checkedRef = useRef(false);

  useEffect(() => {
    if (!currentVersion || checkedRef.current) return;
    checkedRef.current = true;
    const seen = readStorage(SEEN_VERSION_KEY);
    if (!seen) {
      writeStorage(SEEN_VERSION_KEY, currentVersion);
      return;
    }
    if (seen === currentVersion) return;
    writeStorage(SEEN_VERSION_KEY, currentVersion);
    if (isNewerVersion(currentVersion, seen)) {
      pushToast({
        tone: "success",
        topic: "app-updated",
        message: `Updated to B4Work v${currentVersion}`,
        actionLabel: "What's new",
        onAction: () => void navigate({ to: "/settings/$section", params: { section: "about" } }),
      });
    }
  }, [currentVersion, navigate]);
}

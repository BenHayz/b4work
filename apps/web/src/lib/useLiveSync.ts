import type { Alert, BootstrapPayload, SlimEventNotification } from "@b4work/contracts";
import { type Query, type QueryKey, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { getApiBaseUrl, markDaemonOffline, markDaemonReachable, renewSession } from "./api.ts";
import { hasUnloadBlocker } from "./beforeUnload.ts";
import { getBrowserTimeZone } from "./date.ts";
import { countChange, hasLatestChange } from "./latestChange.ts";
import { isListening, takeTurns } from "./listeningTab.ts";
import { takeBackNotification, useNotificationState } from "./notifications.ts";
import { queryKeys } from "./queryKeys.ts";
import {
  deferAppReload,
  getPendingReloadVersion,
  recordInitialAppVersion,
} from "./useAppUpdate.ts";

export type LiveSyncStatus = "connecting" | "connected" | "reconnecting" | "offline";

let lastSseUserMutationSeq = 0;
const reconnectListeners = new Set<() => void>();

/** Triggers an immediate SSE reconnect attempt (for example when the user clicks "Try again"). */
export function reconnectLiveSync(): void {
  for (const listener of reconnectListeners) listener();
}

/** Latest user non-undo event seq observed over SSE (used by AppShell even when bootstrap refetch is skipped). */
export function getLastSseUserMutationSeq(): number {
  return lastSseUserMutationSeq;
}

const BOOTSTRAP_SENSITIVE_ENTITIES = new Set([
  "item",
  "space",
  "spaces",
  "project",
  "projects",
  "status",
  "field_def",
  "module",
  "preset",
  "label",
  "cycle",
  "pin",
  "smart_view",
  "proposal",
  "focus_session",
]);

const NON_BATCH_ENTITIES = new Set([
  "today",
  "routine",
  "standing_order",
  "pin",
  "smart_view",
  "page_template",
]);

/** Approval cards name and describe their live targets, so a change to one of these can outdate a card. */
const PROPOSAL_CARD_ENTITIES = new Set([
  "proposal",
  "item",
  "page",
  "space",
  "project",
  "status",
  "label",
  "cycle",
  "habit",
  "field_def",
]);

const RETRY_STEP_MS = 2_000;
const MAX_RETRY_MS = 30_000;
/** An app update takes about 15 seconds; beyond that, B4Work is probably stopped. */
const OFFLINE_AFTER_MS = 15_000;

/** Changes often come in groups. */
const COLLECT_MS = 100;
const MAX_COLLECT_MS = 1_000;

/** When the data was last replaced by a backup, as this page knows it. Undefined until connected. */
let knownRestoredAt: string | null | undefined;
/** Daemon version this tab first connected to, so an upgrade reloads stale frontend assets. */
let knownServerVersion: string | null | undefined;
/** Daemon time zone last observed over SSE, so day-computed views refresh if it changes. */
let knownServerTimeZone: string | undefined;

export function resetLiveSyncStateForTests(): void {
  knownRestoredAt = undefined;
  knownServerVersion = undefined;
  knownServerTimeZone = undefined;
  lastSseUserMutationSeq = 0;
  restoreReloadHolds = 0;
}

function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) * 1_000;
  }
  const timestamp = Date.parse(trimmed);
  if (!Number.isNaN(timestamp)) {
    return Math.max(0, timestamp - Date.now());
  }
  return null;
}

interface BufferedChange {
  entityType: string;
  action: string;
  entityId: string;
  actorType?: string;
  seq?: number;
}

/**
 * Single SSE live-sync hook:
 * - Tracks live connection state for the status pill
 * - Resyncs queries automatically on reconnect (`connected` event after an error/drop)
 * - Renews the session and reconnects when the browser gives up, as it does after a daemon restart
 * - Lets go of the connection in a background tab, unless it is the one that listens for all of them
 * - Collects changes for a moment, and then loads what they are about, unless the page has it already
 * - Passes on what the user should hear about right away
 */
let restoreReloadHolds = 0;

/** Temporarily pauses SSE auto-reload after a restore while a post-restore confirmation is shown. */
export function holdRestoreReload(): () => void {
  restoreReloadHolds += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    restoreReloadHolds = Math.max(0, restoreReloadHolds - 1);
  };
}

export interface LiveSyncOptions {
  /** When false, closes any open SSE stream and stops reconnect attempts (e.g. unlock screen). */
  enabled?: boolean;
}

export function useLiveSync(
  onAlert: (alert: Alert) => void,
  options: LiveSyncOptions = {},
): LiveSyncStatus {
  const enabled = options.enabled ?? true;
  const alertsEnabled = useNotificationState() === "on";
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<LiveSyncStatus>("connecting");
  const hadConnectedOnce = useRef(false);
  const latestOnAlert = useRef(onAlert);
  latestOnAlert.current = onAlert;

  useEffect(() => {
    if (!enabled) return;
    let source: EventSource | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let offlineTimer: ReturnType<typeof setTimeout> | null = null;
    let isOffline = false;
    let failedAttempts = 0;
    let probeGen = 0;
    let stopped = false;

    const clearOfflineTimer = () => {
      if (offlineTimer) {
        clearTimeout(offlineTimer);
        offlineTimer = null;
      }
    };

    const goOffline = () => {
      clearOfflineTimer();
      isOffline = true;
      markDaemonOffline();
      setStatus("offline");
    };

    const scheduleOffline = () => {
      if (isOffline || offlineTimer) return;
      offlineTimer = setTimeout(goOffline, OFFLINE_AFTER_MS);
    };
    const pendingEvents: BufferedChange[] = [];
    let collectingSince = 0;
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    // Track the server's latest event seq reported by the initial `connected` SSE message so any
    // change committed after initial HTTP queries loaded (or started) and before EventSource
    // finished subscribing triggers a one-shot catch-up refresh (issue #21).
    let pendingInitialConnectSeq: number | null = null;

    /** Loads again what is on the screen, and leaves the rest until it is. "none" leaves all of it. */
    const reload = (queryKey: QueryKey, refetchType?: "none") => {
      const predicate = (query: Query) => !hasLatestChange(query);
      void queryClient.invalidateQueries({ queryKey, refetchType, predicate });
    };

    /** Reloads open views whose day boundaries are computed by the server. */
    const invalidateDayQueries = () => {
      countChange();
      reload(queryKeys.bootstrapPrefix);
      reload(queryKeys.metricsPrefix);
      reload(queryKeys.todayPrefix);
      reload(queryKeys.weeklyReviewPrefix);
      reload(queryKeys.spaceOverviewPrefix);
      reload(queryKeys.projectsPrefix);
      reload(queryKeys.spaceProjectsPrefix);
      reload(queryKeys.itemsPrefix);
      reload(queryKeys.habitsPrefix);
      reload(queryKeys.cyclesPrefix);
      reload(queryKeys.focusPrefix);
    };

    const flushInvalidations = () => {
      flushTimer = null;
      const batch = pendingEvents.splice(0, pendingEvents.length);
      if (batch.length === 0) return;

      const types = new Set(batch.map((b) => b.entityType));
      const isPrivacyErase = batch.some(
        (b) => b.action === "workspace.purged" || b.action === "event.redacted",
      );
      const hasWildcard = types.has("*") || isPrivacyErase;

      const needsBootstrap =
        hasWildcard ||
        batch.some(
          (b) =>
            BOOTSTRAP_SENSITIVE_ENTITIES.has(b.entityType) ||
            (b.entityType === "page" && b.action !== "page.updated"),
        );

      if (needsBootstrap) {
        reload(queryKeys.bootstrapPrefix);
      }
      reload(queryKeys.events());
      // It has something of everything
      reload(queryKeys.weeklyReviewPrefix);
      // On purge/redaction, actively refresh open search & about caches so erased secrets vanish
      // immediately in other tabs; normal edits leave an open search steady until the next query.
      if (isPrivacyErase) {
        reload(queryKeys.searchPrefix);
        reload(queryKeys.about());
      } else {
        reload(queryKeys.searchPrefix, "none");
      }
      if (hasWildcard || batch.some((b) => !NON_BATCH_ENTITIES.has(b.entityType))) {
        reload(queryKeys.batchesPrefix);
      }
      if (
        hasWildcard ||
        types.has("item") ||
        types.has("page") ||
        types.has("space") ||
        types.has("project") ||
        types.has("habit") ||
        types.has("cycle") ||
        types.has("module") ||
        types.has("preset")
      ) {
        reload(queryKeys.trashPrefix);
      }
      if (
        hasWildcard ||
        types.has("item") ||
        types.has("comment") ||
        types.has("page") ||
        types.has("project") ||
        types.has("projects") ||
        types.has("cycle") ||
        types.has("habit") ||
        types.has("habits") ||
        types.has("habit_entries") ||
        types.has("focus_session") ||
        types.has("proposal") ||
        types.has("space") ||
        types.has("spaces") ||
        types.has("status") ||
        types.has("module") ||
        types.has("preset")
      ) {
        reload(queryKeys.spaceOverviewPrefix);
        reload(queryKeys.projectsPrefix);
        reload(queryKeys.spaceProjectsPrefix);
      }

      if (types.has("project") || types.has("projects") || hasWildcard) {
        reload(queryKeys.spaceProjectsPrefix);
        reload(queryKeys.itemsPrefix);
        reload(queryKeys.todayPrefix);
      }

      if (types.has("item") || hasWildcard) {
        reload(queryKeys.itemsPrefix);
        reload(queryKeys.todayPrefix);
        reload(queryKeys.cyclesPrefix);
        reload(queryKeys.metricsPrefix);
        reload(queryKeys.pageBacklinksPrefix);
      }
      if (types.has("today") || hasWildcard) {
        reload(queryKeys.todayPrefix);
      }
      if (types.has("comment") || hasWildcard) {
        reload(queryKeys.itemDetailPrefix);
        reload(queryKeys.itemBacklinksPrefix);
        reload(queryKeys.itemTimelinePrefix);
        reload(queryKeys.pageBacklinksPrefix);
        if (
          hasWildcard ||
          batch.some((event) => event.entityType === "comment" && event.actorType === "agent")
        ) {
          reload(queryKeys.itemsPrefix);
        }
      }
      if (types.has("focus_session") || hasWildcard) {
        reload(queryKeys.focusPrefix);
        reload(queryKeys.todayPrefix);
        reload(queryKeys.metricsPrefix);
      }
      if (types.has("cycle") || hasWildcard) {
        reload(queryKeys.cyclesPrefix);
        reload(queryKeys.metricsPrefix);
      }
      if (types.has("label") || hasWildcard) {
        reload(queryKeys.itemsPrefix);
        reload(queryKeys.todayPrefix);
      }
      if (types.has("habit") || types.has("habits") || types.has("habit_entries") || hasWildcard) {
        reload(queryKeys.habitsPrefix);
        reload(queryKeys.metricsPrefix);
      }
      if (types.has("page") || hasWildcard) {
        // An item lists the pages about it and where it is mentioned
        reload(queryKeys.itemDetailPrefix);
        reload(queryKeys.itemBacklinksPrefix);
        const pageEvents = batch.filter((b) => b.entityType === "page");
        const onlyPageUpdates =
          !hasWildcard &&
          pageEvents.length > 0 &&
          pageEvents.every((b) => b.action === "page.updated" && b.entityId && b.entityId !== "*");
        if (onlyPageUpdates) {
          for (const id of new Set(pageEvents.map((b) => b.entityId))) {
            reload(queryKeys.page(id));
            reload(queryKeys.pageRevisions(id));
          }
          reload(queryKeys.pagesListPrefix);
          reload(["pages", "daily"]);
          reload(queryKeys.pageBacklinksPrefix);
          reload(queryKeys.pagesGraphPrefix);
        } else {
          reload(queryKeys.pagesPrefix);
        }
      }
      if (types.has("page_template") || hasWildcard) {
        reload(queryKeys.pageTemplates());
      }
      if (hasWildcard || batch.some((b) => PROPOSAL_CARD_ENTITIES.has(b.entityType))) {
        reload(queryKeys.proposalsPrefix);
      }
      if (types.has("proposal") || hasWildcard) {
        reload(queryKeys.standingOrdersPrefix);
      }
      if (types.has("standing_order") || hasWildcard) {
        reload(queryKeys.standingOrdersPrefix);
      }
      if (types.has("routine") || hasWildcard) {
        reload(queryKeys.routines());
        reload(queryKeys.backups());
      }
      if (
        hasWildcard ||
        types.has("item") ||
        types.has("page") ||
        types.has("comment") ||
        types.has("space") ||
        types.has("page_template")
      ) {
        reload(queryKeys.fileStorage());
      }
      if (hasWildcard) {
        reload(queryKeys.mirrorConfig());
      }
      if (types.has("smart_view") || hasWildcard) {
        reload(queryKeys.smartViews());
      }
      if (types.has("space") || types.has("spaces") || hasWildcard) {
        reload(queryKeys.spacesPrefix);
        reload(queryKeys.itemsPrefix);
        reload(queryKeys.todayPrefix);
        reload(queryKeys.pagesPrefix);
        reload(queryKeys.cyclesPrefix);
        reload(queryKeys.habitsPrefix);
        reload(queryKeys.metricsPrefix);
        reload(queryKeys.smartViews());
        reload(queryKeys.standingOrdersPrefix);
      }
      if (types.has("status") || hasWildcard) {
        reload(queryKeys.itemsPrefix);
        reload(queryKeys.todayPrefix);
      }
      if (types.has("module") || types.has("preset") || hasWildcard) {
        reload(queryKeys.spacesPrefix);
        reload(queryKeys.pagesPrefix);
        reload(queryKeys.pageTemplates());
        reload(queryKeys.habitsPrefix);
        reload(queryKeys.cyclesPrefix);
        reload(queryKeys.metricsPrefix);
        reload(queryKeys.todayPrefix);
        reload(queryKeys.focusPrefix);
        reload(queryKeys.proposalsPrefix);
        reload(queryKeys.standingOrdersPrefix);
      }
    };

    /** A change made on this page loads everything itself once it is saved, so it goes first. */
    const flushWhenSaved = () => {
      const isSaving = queryClient.isMutating() > 0;
      if (isSaving && performance.now() - collectingSince < MAX_COLLECT_MS) {
        flushTimer = setTimeout(flushWhenSaved, COLLECT_MS);
      } else {
        flushInvalidations();
      }
    };

    const scheduleFlush = (ev: BufferedChange) => {
      countChange();
      pendingEvents.push(ev);
      if (!flushTimer) {
        collectingSince = performance.now();
        flushTimer = setTimeout(flushWhenSaved, COLLECT_MS);
      }
    };

    const triggerFullCatchup = (action: "reconnect" | "catchup") => {
      countChange();
      pendingEvents.push({ entityType: "*", action, entityId: "*" });
      if (flushTimer) clearTimeout(flushTimer);
      flushInvalidations();
    };

    /** Returns true when a cached bootstrap payload is older than `serverLatestSeq`. */
    const checkBootstrapBehind = (serverLatestSeq: number): "behind" | "current" | "unloaded" => {
      const entries = queryClient.getQueriesData<BootstrapPayload>({
        queryKey: queryKeys.bootstrapPrefix,
      });
      let sawBootstrap = false;
      for (const [, data] of entries) {
        if (!data || !Array.isArray(data.recentEvents)) continue;
        sawBootstrap = true;
        const seenSeq = data.recentEvents[0]?.seq ?? 0;
        if (serverLatestSeq > seenSeq) return "behind";
      }
      return sawBootstrap ? "current" : "unloaded";
    };

    const unsubscribeBootstrapWatch = queryClient.getQueryCache().subscribe((event) => {
      if (pendingInitialConnectSeq === null) return;
      if (event.type !== "updated" || event.action.type !== "success") return;
      if (event.query.queryKey[0] !== queryKeys.bootstrapPrefix[0]) return;
      const targetSeq = pendingInitialConnectSeq;
      const state = checkBootstrapBehind(targetSeq);
      if (state === "unloaded") return;
      pendingInitialConnectSeq = null;
      if (state === "behind") {
        triggerFullCatchup("catchup");
      }
    });

    const onConnected = (event: MessageEvent<string>) => {
      const { latestSeq, restoredAt, version, timeZone } = JSON.parse(event.data) as {
        latestSeq?: number;
        restoredAt: string | null;
        version?: string;
        timeZone?: string;
      };
      if (knownRestoredAt !== undefined && restoredAt !== knownRestoredAt) {
        // Nothing this page remembers is true any more, and saving it would undo the restore
        if (restoreReloadHolds === 0) {
          window.location.reload();
        }
        return;
      }
      knownRestoredAt = restoredAt;
      if (knownServerVersion !== undefined && version && version !== knownServerVersion) {
        if (getPendingReloadVersion() === version) {
          reload(queryKeys.about());
        } else if (!hasUnloadBlocker()) {
          knownServerVersion = version;
          window.location.reload();
          return;
        } else {
          deferAppReload(version);
          reload(queryKeys.about());
        }
      } else if (version) {
        knownServerVersion = version;
        recordInitialAppVersion(version);
      }
      const serverTimeZoneChanged =
        knownServerTimeZone !== undefined && Boolean(timeZone) && timeZone !== knownServerTimeZone;
      if (timeZone) knownServerTimeZone = timeZone;
      const isReconnect = hadConnectedOnce.current;
      hadConnectedOnce.current = true;
      failedAttempts = 0;
      clearOfflineTimer();
      isOffline = false;
      markDaemonReachable();
      setStatus("connected");
      if (isReconnect) {
        pendingInitialConnectSeq = null;
        triggerFullCatchup("reconnect");
      } else {
        if (typeof latestSeq === "number" && latestSeq > 0) {
          const state = checkBootstrapBehind(latestSeq);
          if (state === "behind") {
            pendingInitialConnectSeq = null;
            triggerFullCatchup("catchup");
          } else if (state === "unloaded") {
            pendingInitialConnectSeq = latestSeq;
          }
        }
        if (serverTimeZoneChanged) {
          invalidateDayQueries();
        }
      }
    };

    const onTimezone = (event: MessageEvent<string>) => {
      try {
        const parsed = JSON.parse(event.data) as { current?: string };
        if (parsed.current) knownServerTimeZone = parsed.current;
      } catch {
        // Refresh day-computed queries even if the event payload was empty
      }
      invalidateDayQueries();
    };

    const onChange = (event: MessageEvent<string>) => {
      try {
        const parsed = JSON.parse(event.data) as SlimEventNotification;
        if (
          parsed.actorType === "user" &&
          parsed.action !== "event.undone" &&
          typeof parsed.seq === "number" &&
          parsed.seq > lastSseUserMutationSeq
        ) {
          lastSseUserMutationSeq = parsed.seq;
        }
        if (parsed.actorType === "user") {
          takeBackNotification(`${parsed.entityType}:${parsed.entityId}`);
        }
        scheduleFlush({
          entityType: parsed.entityType,
          action: parsed.action,
          entityId: parsed.entityId,
          actorType: parsed.actorType,
          seq: parsed.seq,
        });
      } catch {
        scheduleFlush({ entityType: "*", action: "unknown", entityId: "*" });
      }
    };

    const onAlertMessage = (event: MessageEvent<string>) => {
      latestOnAlert.current(JSON.parse(event.data) as Alert);
    };

    const probeStreamFailure = (attempt: number, gen: number) => {
      const retryWithBackoff = () => {
        retryTimer = setTimeout(
          () => {
            void renewSession().then(connect);
          },
          Math.min(attempt * RETRY_STEP_MS, MAX_RETRY_MS),
        );
      };

      void fetch(`${getApiBaseUrl()}/api/stream`, {
        method: "HEAD",
        credentials: "include",
        cache: "no-store",
      })
        .then((res) => {
          if (stopped || !isListening() || gen !== probeGen) return;
          if (res.status === 401) {
            // Daemon is reachable, but the session expired on a token-protected daemon.
            clearOfflineTimer();
            isOffline = false;
            markDaemonReachable();
            setStatus("reconnecting");
            void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix });
            return;
          }
          if (res.status === 429) {
            clearOfflineTimer();
            isOffline = false;
            markDaemonReachable();
            setStatus("reconnecting");
            const retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"));
            const delay =
              retryAfterMs !== null
                ? Math.min(Math.max(retryAfterMs, 1_000), MAX_RETRY_MS)
                : Math.min(attempt * RETRY_STEP_MS, MAX_RETRY_MS);
            retryTimer = setTimeout(connect, delay);
            return;
          }
          const contentType = res.headers.get("content-type")?.toLowerCase() ?? "";
          if (res.ok && contentType.startsWith("text/event-stream")) {
            markDaemonReachable();
            if (!isOffline) setStatus("reconnecting");
            scheduleOffline();
            retryWithBackoff();
            return;
          }
          goOffline();
          retryWithBackoff();
        })
        .catch(() => {
          if (stopped || !isListening() || gen !== probeGen) return;
          goOffline();
          retryWithBackoff();
        });
    };

    const onError = () => {
      if (source?.readyState !== EventSource.CLOSED) {
        // Browsers keep retrying a refused connection in CONNECTING state forever; escalate to
        // "offline" after the update window so the app clearly says B4Work isn't running.
        if (!isOffline) setStatus("reconnecting");
        scheduleOffline();
        return;
      }
      // Browsers retry a dropped connection but give up once the daemon answers with an error, as it
      // does after a restart has ended this tab's session.
      const attempt = failedAttempts;
      failedAttempts += 1;
      if (attempt === 0) {
        if (!isOffline) setStatus("reconnecting");
        scheduleOffline();
        retryTimer = setTimeout(() => {
          void renewSession().then(connect);
        }, 0);
        return;
      }
      if (!isOffline) setStatus("reconnecting");
      probeGen += 1;
      probeStreamFailure(attempt, probeGen);
    };

    const disconnect = () => {
      probeGen += 1;
      source?.removeEventListener("connected", onConnected);
      source?.removeEventListener("change", onChange);
      source?.removeEventListener("alert", onAlertMessage);
      source?.removeEventListener("timezone", onTimezone);
      source?.removeEventListener("error", onError);
      source?.close();
    };

    const connect = () => {
      if (stopped || !isListening()) return;
      disconnect();
      const streamPath = alertsEnabled ? "/api/stream?alerts=1" : "/api/stream";
      source = new EventSource(`${getApiBaseUrl()}${streamPath}`, { withCredentials: true });
      source.addEventListener("connected", onConnected);
      source.addEventListener("change", onChange);
      source.addEventListener("alert", onAlertMessage);
      source.addEventListener("timezone", onTimezone);
      source.addEventListener("error", onError);
    };

    let knownBrowserTimeZone = getBrowserTimeZone();
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") return;
      const nextBrowserTz = getBrowserTimeZone();
      if (nextBrowserTz && knownBrowserTimeZone && nextBrowserTz !== knownBrowserTimeZone) {
        knownBrowserTimeZone = nextBrowserTz;
        invalidateDayQueries();
      } else if (nextBrowserTz) {
        knownBrowserTimeZone = nextBrowserTz;
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    const reconnectNow = () => {
      if (stopped || !isListening()) return;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      clearOfflineTimer();
      isOffline = false;
      failedAttempts = 0;
      probeGen += 1;
      setStatus("reconnecting");
      void renewSession().then(connect);
    };
    reconnectListeners.add(reconnectNow);

    const stopTurns = takeTurns((listens) => {
      if (retryTimer) clearTimeout(retryTimer);
      clearOfflineTimer();
      if (!listens) return disconnect();
      failedAttempts = 0;
      // So that it catches up with what it has missed, also when it never listened before
      hadConnectedOnce.current = true;
      connect();
    });
    connect();

    return () => {
      stopped = true;
      unsubscribeBootstrapWatch();
      reconnectListeners.delete(reconnectNow);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      stopTurns();
      if (flushTimer) clearTimeout(flushTimer);
      if (retryTimer) clearTimeout(retryTimer);
      clearOfflineTimer();
      disconnect();
    };
  }, [queryClient, enabled, alertsEnabled]);

  return status;
}

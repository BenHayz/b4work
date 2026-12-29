import { useEffect, useState } from "react";

export const AGENTS_LAST_VISIT_STORAGE_KEY = "b4work:agents-last-visit:v1";

type VisitMap = Record<string, string>;

function readVisitMap(): VisitMap {
  try {
    const raw = window.localStorage.getItem(AGENTS_LAST_VISIT_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: VisitMap = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string" && v.length > 0) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function maxIso(a: string | null | undefined, b: string | null | undefined): string | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return a >= b ? a : b;
}

/**
 * Returns the ISO timestamp of the user's previous visit to *What agents did* (global or a Space).
 * For a Space view, takes the newer of that Space's visit and the global Agents page visit so
 * changes already reviewed globally aren't marked new again in the Space tab.
 */
export function readAgentsLastVisit(spaceId?: string): string | null {
  const map = readVisitMap();
  if (!spaceId) return map.global ?? null;
  return maxIso(map[spaceId], map.global);
}

/** Records the latest timestamp seen in *What agents did* (moving the watermark forward only). */
export function recordAgentsVisit(atIso: string, spaceId?: string): void {
  try {
    const map = readVisitMap();
    const key = spaceId ?? "global";
    const next = maxIso(map[key], atIso) ?? atIso;
    if (map[key] === next) return;
    map[key] = next;
    window.localStorage.setItem(AGENTS_LAST_VISIT_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota / private browsing errors
  }
}

/**
 * Captures the user's previous visit timestamp for this visit (keeping "New" badges visible
 * throughout the visit) and records the updated watermark once agent changes have loaded.
 */
export function useAgentsLastVisit(options: {
  spaceId?: string;
  isLoaded: boolean;
  latestAt?: string | null;
}): string | null {
  const { spaceId, isLoaded, latestAt } = options;
  const scope = spaceId ?? "global";
  const [snapshot, setSnapshot] = useState<{ scope: string; seenAt: string | null }>(() => ({
    scope,
    seenAt: readAgentsLastVisit(spaceId),
  }));

  if (snapshot.scope !== scope) {
    setSnapshot({ scope, seenAt: readAgentsLastVisit(spaceId) });
  }

  useEffect(() => {
    if (!isLoaded) return;
    const nowIso = new Date().toISOString();
    const watermark = maxIso(latestAt, nowIso) ?? nowIso;
    // Defer by one macrotask so React StrictMode's synchronous double-mount cancels timer 1
    // without overwriting the previous-visit watermark before mount 2 reads it.
    const timer = window.setTimeout(() => {
      recordAgentsVisit(watermark, spaceId);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [isLoaded, latestAt, spaceId]);

  return snapshot.scope === scope ? snapshot.seenAt : readAgentsLastVisit(spaceId);
}

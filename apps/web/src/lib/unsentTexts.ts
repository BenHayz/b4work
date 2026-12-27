import { useSyncExternalStore } from "react";
import { registerUnloadBlocker } from "./beforeUnload.ts";

/** Browser storage key for unsent comments and Hand off drafts. */
export const UNSENT_TEXTS_STORAGE_KEY = "b4work:unsent-texts:v1";

/** What someone has written on an item and not sent yet. */
interface Unsent {
  text: string;
  /** What it was for when they began. Null when they have sent a part of it since. */
  purpose: string | null;
}

/** What someone has written in Hand off for an item and not sent yet. */
export interface HandOffDraft {
  instructions: string;
  /** Set only when changed from the item's current `agentRef`. */
  agentRef?: string;
}

interface StoredUnsentTexts {
  comments?: Record<string, Unsent>;
  handoffs?: Record<string, HandOffDraft>;
}

/** By item, so that its panel, dialogs, and rows in a list share it and survive reloads. */
const comments = new Map<string, Unsent>();
const handoffs = new Map<string, HandOffDraft>();
const listeners = new Set<() => void>();

let hydrated = false;
let loadedFrom: Storage | null = null;
let persistFailed = false;

function getStorage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function loadParsed(parsed: unknown): void {
  if (!isRecord(parsed)) return;
  if (isRecord(parsed.comments)) {
    for (const [id, entry] of Object.entries(parsed.comments)) {
      if (!id || !isRecord(entry)) continue;
      if (typeof entry.text !== "string" || !entry.text) continue;
      const purpose = typeof entry.purpose === "string" ? entry.purpose : null;
      comments.set(id, { text: entry.text, purpose });
    }
  }
  if (isRecord(parsed.handoffs)) {
    for (const [id, entry] of Object.entries(parsed.handoffs)) {
      if (!id || !isRecord(entry)) continue;
      const instructions = typeof entry.instructions === "string" ? entry.instructions : "";
      const agentRef = typeof entry.agentRef === "string" ? entry.agentRef : undefined;
      if (!instructions && agentRef === undefined) continue;
      handoffs.set(id, agentRef === undefined ? { instructions } : { instructions, agentRef });
    }
  }
}

function ensureLoaded(): void {
  const storage = getStorage();
  if (hydrated && storage === loadedFrom) return;
  hydrated = true;
  loadedFrom = storage;
  comments.clear();
  handoffs.clear();
  persistFailed = false;
  if (!storage) return;
  try {
    const raw = storage.getItem(UNSENT_TEXTS_STORAGE_KEY);
    if (!raw) return;
    loadParsed(JSON.parse(raw));
  } catch {
    // Corrupt or unreadable storage: keep working in memory without crashing
  }
}

function persist(): void {
  const storage = getStorage();
  if (comments.size === 0 && handoffs.size === 0) {
    persistFailed = false;
    if (!storage) return;
    try {
      storage.removeItem(UNSENT_TEXTS_STORAGE_KEY);
    } catch {
      // Nothing unsent remains in memory, so removal failure cannot lose text
    }
    return;
  }
  if (!storage) {
    persistFailed = true;
    return;
  }
  const payload: StoredUnsentTexts = {};
  if (comments.size > 0) payload.comments = Object.fromEntries(comments);
  if (handoffs.size > 0) payload.handoffs = Object.fromEntries(handoffs);
  try {
    storage.setItem(UNSENT_TEXTS_STORAGE_KEY, JSON.stringify(payload));
    persistFailed = false;
  } catch {
    // Full or blocked storage: keep drafts in memory and warn on beforeunload
    persistFailed = true;
  }
}

function notify(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function keepComment(itemId: string, next: Unsent): void {
  ensureLoaded();
  const before = comments.get(itemId);
  const normalized = next.text ? next : undefined;
  if (before?.text === normalized?.text && before?.purpose === normalized?.purpose) return;
  if (normalized) comments.set(itemId, normalized);
  else comments.delete(itemId);
  persist();
  notify();
}

function updateHandOff(
  itemId: string,
  change: (current: HandOffDraft | undefined) => HandOffDraft | null,
): void {
  ensureLoaded();
  const before = handoffs.get(itemId);
  const rawNext = change(before);
  const next =
    rawNext && (rawNext.instructions !== "" || rawNext.agentRef !== undefined)
      ? rawNext
      : undefined;
  if (before?.instructions === next?.instructions && before?.agentRef === next?.agentRef) return;
  if (next) handoffs.set(itemId, next);
  else handoffs.delete(itemId);
  persist();
  notify();
}

/** True when unsent text could not be saved to browser storage and would be lost on reload. */
export function hasUnpersistedUnsentTexts(): boolean {
  ensureLoaded();
  return persistFailed && (comments.size > 0 || handoffs.size > 0);
}

registerUnloadBlocker(hasUnpersistedUnsentTexts);

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.storageArea !== getStorage()) return;
    if (event.key !== null && event.key !== UNSENT_TEXTS_STORAGE_KEY) return;
    hydrated = false;
    ensureLoaded();
    notify();
  });
}

/** The text that someone writes on an item. `purpose` says what sending it would do right now. */
export function useUnsentText(itemId: string, purpose: string) {
  const { text = "", purpose: first = null } =
    useSyncExternalStore(subscribe, () => {
      ensureLoaded();
      return comments.get(itemId);
    }) ?? {};
  return {
    text,
    /** Whether sending it does something else by now than when they began to write. */
    hasNewPurpose: first !== null && first !== purpose,
    write: (next: string) => {
      ensureLoaded();
      const currentPurpose = comments.get(itemId)?.purpose ?? null;
      keepComment(itemId, { text: next, purpose: currentPurpose ?? purpose });
    },
  };
}

/** Takes out what was sent, and leaves what someone has written after it. Returns what is left. */
export function takeOutSent(itemId: string, sent: string): string {
  ensureLoaded();
  const text = comments.get(itemId)?.text ?? "";
  const left = text.trimStart().startsWith(sent)
    ? text.trimStart().slice(sent.length).trimStart()
    : text;
  keepComment(itemId, { text: left, purpose: null });
  return left;
}

/** What someone is writing in Hand off for an item, kept until it is sent or emptied. */
export function useUnsentHandOff(itemId: string, defaultAgentRef: string) {
  const stored = useSyncExternalStore(subscribe, () => {
    ensureLoaded();
    return handoffs.get(itemId);
  });
  return {
    instructions: stored?.instructions ?? "",
    agentRef: stored?.agentRef ?? defaultAgentRef,
    setInstructions: (next: string) =>
      updateHandOff(itemId, (current) => ({
        instructions: next,
        ...(current?.agentRef !== undefined ? { agentRef: current.agentRef } : {}),
      })),
    setAgentRef: (next: string) =>
      updateHandOff(itemId, (current) => ({
        instructions: current?.instructions ?? "",
        ...(next !== defaultAgentRef ? { agentRef: next } : {}),
      })),
    clear: () => clearHandOff(itemId),
  };
}

/** Clears the saved Hand off draft for an item. */
export function clearHandOff(itemId: string): void {
  updateHandOff(itemId, () => null);
}

/** Clears only the in-memory cache so the next read reloads from `localStorage`. */
export function resetUnsentTextsCacheForTests(): void {
  hydrated = false;
  loadedFrom = null;
  comments.clear();
  handoffs.clear();
  persistFailed = false;
  notify();
}

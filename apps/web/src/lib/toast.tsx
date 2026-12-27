import { RotateCcw, X } from "lucide-react";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import { BidiSentence } from "../ui/BidiText.tsx";

export interface ToastItem {
  id: string;
  tone: "info" | "error" | "success";
  message: string;
  /** Takes the place of an earlier message on the same topic, so that they don't pile up. */
  topic?: string;
  actionLabel?: string;
  onAction?: () => void;
  secondaryActionLabel?: string;
  onSecondaryAction?: () => void;
  /** Called once when the toast leaves the screen (by timeout, button, replacement, or close). */
  onDismiss?: () => void;
}

/** What people who read slowly need. */
const READING_MS_PER_CHARACTER = 80;
const TICK_MS = 500;

/** Below a dialog, nobody can read a message well or click on it. */
const isCovered = () => document.querySelector("dialog[open]") !== null;

interface ToastBus {
  push: (toast: Omit<ToastItem, "id">) => void;
}

const listeners = new Set<(toast: ToastItem) => void>();

export function pushToast(toast: Omit<ToastItem, "id">): void {
  const item: ToastItem = {
    ...toast,
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
  };
  for (const listener of listeners) {
    listener(item);
  }
}

const ToastContext = createContext<ToastBus>({ push: pushToast });

export function useToast(): ToastBus {
  return useContext(ToastContext);
}

export function ToastProvider(props: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  const dismiss = useCallback((id: string) => {
    setToasts((prev) => {
      const removed = prev.find((t) => t.id === id);
      removed?.onDismiss?.();
      return prev.filter((t) => t.id !== id);
    });
  }, []);

  const push = useCallback((toast: Omit<ToastItem, "id">) => {
    pushToast(toast);
  }, []);

  // Must stay referentially stable: editors list this in effect deps, so a new identity on every
  // toast would re-run their flush-on-unmount cleanup mid-edit and revert unsaved text.
  const bus = useMemo<ToastBus>(() => ({ push }), [push]);

  useEffect(() => {
    const timers = new Set<ReturnType<typeof setTimeout>>();
    /** Takes a message away once people could see it for this long. */
    const countDown = (id: string, leftMs: number) => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        const stillMs = isCovered() ? leftMs : leftMs - TICK_MS;
        if (stillMs > 0) countDown(id, stillMs);
        else dismiss(id);
      }, TICK_MS);
      timers.add(timer);
    };
    const handler = (toast: ToastItem) => {
      setToasts((prev) => {
        const kept: ToastItem[] = [];
        for (const existing of prev) {
          if (toast.topic && existing.topic === toast.topic) {
            existing.onDismiss?.();
          } else {
            kept.push(existing);
          }
        }
        const dropped = kept.length > 3 ? kept.slice(0, kept.length - 3) : [];
        for (const old of dropped) old.onDismiss?.();
        return [...kept.slice(-3), toast];
      });
      const shortestMs = toast.tone === "error" || toast.actionLabel ? 6000 : 4500;
      countDown(toast.id, Math.max(shortestMs, toast.message.length * READING_MS_PER_CHARACTER));
    };
    listeners.add(handler);
    return () => {
      listeners.delete(handler);
      for (const t of timers) clearTimeout(t);
      timers.clear();
    };
  }, [dismiss]);

  return (
    <ToastContext.Provider value={bus}>
      {props.children}
      <div
        aria-live="polite"
        className="pointer-events-none fixed inset-x-3 bottom-4 z-50 flex flex-col gap-2 sm:inset-x-auto sm:right-4 sm:w-full sm:max-w-sm"
      >
        {toasts.map((toast) => (
          <div
            key={toast.id}
            role={toast.tone === "error" ? "alert" : "status"}
            className={`pointer-events-auto flex items-center justify-between gap-3 rounded-lg border px-3.5 py-2.5 text-sm shadow-lg ${
              toast.tone === "error"
                ? "border-danger/50 bg-surface-card text-red-200"
                : "border-border-strong bg-surface-card text-ink-primary"
            }`}
          >
            <span className="min-w-0 flex-1">
              <BidiSentence text={toast.message} />
            </span>
            <div className="flex shrink-0 items-center gap-1.5">
              {toast.actionLabel && toast.onAction && (
                <button
                  type="button"
                  onClick={() => {
                    toast.onAction?.();
                    dismiss(toast.id);
                  }}
                  className="inline-flex items-center gap-1 rounded border border-border-strong px-2 py-0.5 text-xs font-medium text-ink-primary hover:bg-surface-hover focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
                >
                  {(toast.actionLabel.startsWith("Undo") ||
                    toast.actionLabel.startsWith("Redo")) && <RotateCcw className="h-3 w-3" />}
                  {toast.actionLabel}
                </button>
              )}
              {toast.secondaryActionLabel && toast.onSecondaryAction && (
                <button
                  type="button"
                  onClick={() => {
                    toast.onSecondaryAction?.();
                    dismiss(toast.id);
                  }}
                  className="inline-flex items-center gap-1 rounded border border-accent/40 bg-accent/15 px-2 py-0.5 text-xs font-medium text-indigo-200 hover:bg-accent/25 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
                >
                  {toast.secondaryActionLabel}
                </button>
              )}
              <button
                type="button"
                aria-label="Dismiss notification"
                onClick={() => dismiss(toast.id)}
                className="rounded p-0.5 text-ink-secondary hover:bg-surface-hover hover:text-ink-primary focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

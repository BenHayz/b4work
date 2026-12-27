import { Component, type ErrorInfo, type ReactNode } from "react";
import { ApiError, checkDaemonHealth, isUnreachableError } from "../lib/api.ts";
import { resetLazyRetries } from "../lib/lazyRetry.tsx";

export interface ErrorFallbackProps {
  error: Error;
  retry: () => void;
}

interface Props {
  label?: string;
  /** Resets a caught error when this changes while the boundary stays mounted. */
  resetKey?: string | number | boolean | null;
  /** Optional plain-language explanation shown instead of the default generic message. */
  message?: string;
  /** Custom UI for non-preload errors (such as raw Markdown recovery for a broken page). */
  fallback?: (props: ErrorFallbackProps) => ReactNode;
  /** Wraps any rendered fallback (including offline/update states), e.g. with an item panel frame. */
  wrapFallback?: (content: ReactNode) => ReactNode;
  /** Interval in ms for checking `/api/health` while offline. */
  pollMs?: number;
  children: ReactNode;
}

type PreloadCheck = "checking" | "offline" | "update";

interface State {
  error: Error | null;
  preloadCheck: PreloadCheck | null;
  isStarting: boolean;
}

/** An app update replaces the files of screens that a tab hasn't opened yet. */
const missingFileErrors = new WeakSet<Error>();
window.addEventListener("vite:preloadError", (event) => {
  missingFileErrors.add(event.payload);
});

const CHUNK_LOAD_ERROR_RE = /dynamically imported module|Importing a module script failed/i;

function isPreloadError(error: Error): boolean {
  return missingFileErrors.has(error) || CHUNK_LOAD_ERROR_RE.test(error.message);
}

function describeBoundaryError(error: Error, label?: string, customMessage?: string): string {
  if (error instanceof ApiError && error.message) return error.message;
  if (isUnreachableError(error)) return "B4Work isn't running right now.";
  if (customMessage) return customMessage;
  return label ? `Something went wrong while showing ${label}.` : "Something went wrong.";
}

const HEALTH_POLL_MS = 2_000;

export class ErrorBoundary extends Component<Props, State> {
  override state: State = { error: null, preloadCheck: null, isStarting: false };
  private unmounted = false;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;

  static getDerivedStateFromError(error: Error): State {
    return {
      error,
      preloadCheck: isPreloadError(error) ? "checking" : null,
      isStarting: false,
    };
  }

  override componentDidMount(): void {
    this.unmounted = false;
  }

  override componentDidUpdate(prevProps: Props): void {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.retry();
    }
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`[ErrorBoundary:${this.props.label ?? "slot"}]`, error, info);
    if (isPreloadError(error)) void this.verifyDaemon(error);
  }

  override componentWillUnmount(): void {
    this.unmounted = true;
    this.clearPoll();
    if (this.state.error) resetLazyRetries();
  }

  private clearPoll(): void {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private retry = (): void => {
    this.clearPoll();
    resetLazyRetries();
    this.setState({ error: null, preloadCheck: null, isStarting: false });
  };

  private async verifyDaemon(forError: Error): Promise<void> {
    this.clearPoll();
    const reachable = await checkDaemonHealth();
    if (this.unmounted || this.state.error !== forError) return;
    if (reachable) {
      if (this.state.preloadCheck === "offline") {
        // B4Work is running again — open the screen automatically without a destructive reload
        resetLazyRetries();
        this.setState({ error: null, preloadCheck: null, isStarting: false });
      } else {
        // B4Work is running and the old chunk is genuinely gone after an update
        this.setState({ preloadCheck: "update", isStarting: false });
      }
      return;
    }
    this.setState({ preloadCheck: "offline", isStarting: false });
    this.pollTimer = setTimeout(
      () => void this.verifyDaemon(forError),
      this.props.pollMs ?? HEALTH_POLL_MS,
    );
  }

  private startDesktop = async (): Promise<void> => {
    const { error } = this.state;
    if (!error || this.state.isStarting) return;
    this.setState({ isStarting: true });
    try {
      await window.b4workDesktop?.start();
    } catch {
      // verifyDaemon updates the state cleanly
    }
    if (!this.unmounted && this.state.error === error) {
      await this.verifyDaemon(error);
    }
  };

  override render() {
    const { error, preloadCheck, isStarting } = this.state;
    if (error) {
      const { label, message, fallback, wrapFallback } = this.props;
      const present = (node: ReactNode) => (wrapFallback ? wrapFallback(node) : node);

      if (preloadCheck === "checking") {
        return present(
          <div className="mx-auto max-w-xl rounded-lg border border-border-subtle bg-surface-card p-6 text-sm text-ink-secondary">
            Checking B4Work…
          </div>,
        );
      }

      if (preloadCheck === "offline") {
        const isDesktop = Boolean(window.b4workDesktop);
        return present(
          <div
            role="alert"
            className="mx-auto max-w-xl rounded-lg border border-warning/50 bg-surface-card p-6"
          >
            <h2 className="text-base font-semibold text-ink-primary">B4Work isn't running</h2>
            <p className="mt-1.5 text-sm text-ink-secondary">
              Could not open {label ?? "this screen"} right now. Any unsaved text stays safe here.{" "}
              {isDesktop ? (
                "Start B4Work and this screen will open by itself."
              ) : (
                <>
                  Start it with <code>b4work start</code>, and this screen will open by itself.
                </>
              )}
            </p>
            {isDesktop && (
              <button
                type="button"
                disabled={isStarting}
                onClick={() => void this.startDesktop()}
                className="mt-4 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-white hover:bg-accent-hover disabled:opacity-50 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent forced-colors:border forced-colors:border-[ButtonBorder]"
              >
                {isStarting ? "Starting…" : "Start it"}
              </button>
            )}
          </div>,
        );
      }

      if (preloadCheck === null && fallback) {
        return present(fallback({ error, retry: this.retry }));
      }

      const needsReload = preloadCheck === "update";
      const title = needsReload
        ? `Reload to open ${label ?? "this"}`
        : label
          ? `Could not show ${label}`
          : "Something went wrong";
      return present(
        <div
          role="alert"
          className="mx-auto max-w-xl rounded-lg border border-danger/40 bg-surface-card p-6"
        >
          <h2 className="text-base font-semibold text-ink-primary">{title}</h2>
          <p className="mt-1.5 text-sm text-ink-secondary">
            {needsReload
              ? "B4Work was updated or restarted since you opened it."
              : describeBoundaryError(error, label, message)}
          </p>
          <button
            type="button"
            onClick={() => {
              if (needsReload) {
                window.location.reload();
              } else {
                this.retry();
              }
            }}
            className="mt-4 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-white hover:bg-accent-hover focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent forced-colors:border forced-colors:border-[ButtonBorder]"
          >
            {needsReload ? "Reload" : "Try again"}
          </button>
        </div>,
      );
    }

    return this.props.children;
  }
}

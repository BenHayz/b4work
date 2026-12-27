import { capitalize } from "@b4work/contracts/words";
import { Component, type ErrorInfo, type ReactNode } from "react";
import { checkDaemonHealth, explainError } from "../lib/api.ts";
import { resetLazyRetries } from "../lib/lazyRetry.tsx";

interface Props {
  label?: string;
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
      const { label } = this.props;
      if (preloadCheck === "checking") {
        return (
          <div className="mx-auto max-w-xl rounded-lg border border-border-subtle bg-surface-card p-6 text-sm text-ink-secondary">
            Checking B4Work…
          </div>
        );
      }

      if (preloadCheck === "offline") {
        const isDesktop = Boolean(window.b4workDesktop);
        return (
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
          </div>
        );
      }

      const needsReload = preloadCheck === "update";
      const title = needsReload
        ? `Reload to open ${label ?? "this"}`
        : label
          ? `${capitalize(label)} encountered an error`
          : "Something went wrong";
      return (
        <div className="mx-auto max-w-xl rounded-lg border border-danger/40 bg-surface-card p-6">
          <h2 className="text-base font-semibold text-ink-primary">{title}</h2>
          <p className="mt-1.5 text-sm text-ink-secondary">
            {needsReload
              ? "B4Work was updated or restarted since you opened it."
              : explainError(error)}
          </p>
          <button
            type="button"
            onClick={() => {
              if (needsReload) {
                window.location.reload();
              } else {
                resetLazyRetries();
                this.setState({ error: null, preloadCheck: null, isStarting: false });
              }
            }}
            className="mt-4 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-white hover:bg-accent-hover focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent forced-colors:border forced-colors:border-[ButtonBorder]"
          >
            {needsReload ? "Reload" : "Try again"}
          </button>
        </div>
      );
    }

    return this.props.children;
  }
}

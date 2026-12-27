// A browser opens six connections to one address, and a tab that listens for changes keeps one of
// them. With six tabs open, nothing would load any more in any of them. So the tabs that someone can
// see listen, and of those in the background only one, which tells about what agents need.

const LOCK = "b4work-listens-in-background";

/** Someone who looks through a few tabs shouldn't connect each of them again. */
const LEAVE_AFTER_MS = 2_000;

let listens = true;

/** A tab that doesn't listen may have missed something, so it shouldn't tell anyone about anything. */
export function isListening(): boolean {
  return listens;
}

/** Says when this tab has to begin to listen and when it has to stop. */
export function takeTurns(onTurn: (listens: boolean) => void): () => void {
  let background: AbortController | undefined;

  function turn(now: boolean): void {
    if (now === listens) return;
    listens = now;
    onTurn(now);
  }

  /** Listens until someone looks at this tab or closes it. Then the next one gets the lock. */
  function goToBackground(): void {
    background = new AbortController();
    const { signal } = background;
    const timer = setTimeout(() => turn(false), LEAVE_AFTER_MS);
    signal.addEventListener("abort", () => clearTimeout(timer));
    const listenOn = () => {
      clearTimeout(timer);
      if (signal.aborted) return;
      turn(true);
      return new Promise<void>((done) => signal.addEventListener("abort", () => done()));
    };
    // Browsers only have locks at a secure address, and only there they have notifications
    navigator.locks?.request(LOCK, { signal }, listenOn).catch(() => {});
  }

  function onVisibility(): void {
    background?.abort();
    if (document.visibilityState === "hidden") goToBackground();
    else turn(true);
  }

  listens = document.visibilityState !== "hidden";
  if (!listens) goToBackground();
  document.addEventListener("visibilitychange", onVisibility);
  return () => {
    document.removeEventListener("visibilitychange", onVisibility);
    background?.abort();
    listens = true;
  };
}

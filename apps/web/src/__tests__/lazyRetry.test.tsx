import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { type Ref, Suspense, startTransition, useImperativeHandle, useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { lazyRetry, resetLazyRetries } from "../lib/lazyRetry.tsx";
import { ErrorBoundary } from "../ui/ErrorBoundary.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("lazyRetry", () => {
  it("renders a preloaded component synchronously without ever showing the Suspense fallback", async () => {
    function Greeting({ name }: { name: string }) {
      return <h1>Hello {name}</h1>;
    }
    const loader = vi.fn(async () => ({ default: Greeting }));
    const LazyGreeting = lazyRetry(loader);

    expect(LazyGreeting.isLoaded()).toBe(false);
    await LazyGreeting.preload();
    expect(LazyGreeting.isLoaded()).toBe(true);
    expect(loader).toHaveBeenCalledOnce();

    let fallbackRenders = 0;
    function Fallback() {
      fallbackRenders += 1;
      return <p>Loading…</p>;
    }

    render(
      <Suspense fallback={<Fallback />}>
        <LazyGreeting name="Alex" />
      </Suspense>,
    );

    expect(fallbackRenders).toBe(0);
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(screen.getByRole("heading", { name: "Hello Alex" })).toBeTruthy();
    expect(loader).toHaveBeenCalledOnce();
  });

  it("deduplicates concurrent preload calls and renders while a load is in flight", async () => {
    const pending = deferred<{ default: () => React.JSX.Element }>();
    const loader = vi.fn(() => pending.promise);
    const LazyPanel = lazyRetry(loader);

    const p1 = LazyPanel.preload();
    const p2 = LazyPanel.preload();
    render(
      <Suspense fallback={<p>Loading…</p>}>
        <LazyPanel />
      </Suspense>,
    );

    expect(loader).toHaveBeenCalledOnce();
    expect(screen.getByText("Loading…")).toBeTruthy();

    await act(async () => {
      pending.resolve({ default: () => <p>Panel ready</p> });
      await Promise.all([p1, p2]);
    });

    expect(LazyPanel.isLoaded()).toBe(true);
    expect(await screen.findByText("Panel ready")).toBeTruthy();
  });

  it("does not poison the cache when preload fails before the first render", async () => {
    let attempts = 0;
    const LazyScreen = lazyRetry(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("offline");
      return { default: () => <p>Recovered screen</p> };
    });

    await expect(LazyScreen.preload()).rejects.toThrow("offline");
    expect(LazyScreen.isLoaded()).toBe(false);

    render(
      <Suspense fallback={<p>Loading…</p>}>
        <LazyScreen />
      </Suspense>,
    );

    expect(await screen.findByText("Recovered screen")).toBeTruthy();
    expect(attempts).toBe(2);
    expect(LazyScreen.isLoaded()).toBe(true);
  });

  it("recovers cleanly after a render failure once resetLazyRetries is called", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let shouldFail = true;
    const loader = vi.fn(async () => {
      if (shouldFail) throw new Error("temporary failure");
      return { default: () => <p>Back online</p> };
    });
    const LazyView = lazyRetry(loader);

    render(
      <ErrorBoundary label="Views">
        <Suspense fallback={<p>Loading…</p>}>
          <LazyView />
        </Suspense>
      </ErrorBoundary>,
    );

    expect(await screen.findByRole("heading", { name: "Could not show Views" })).toBeTruthy();
    expect(screen.getByText("Something went wrong while showing Views.")).toBeTruthy();
    expect(screen.queryByText("temporary failure")).toBeNull();
    expect(LazyView.isLoaded()).toBe(false);

    shouldFail = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));

    expect(await screen.findByText("Back online")).toBeTruthy();
    expect(loader).toHaveBeenCalledTimes(2);
    expect(LazyView.isLoaded()).toBe(true);

    // Subsequent mounts render synchronously with no fallback
    cleanup();
    let fallbackRenders = 0;
    function Fallback() {
      fallbackRenders += 1;
      return <p>Loading…</p>;
    }
    resetLazyRetries();
    render(
      <Suspense fallback={<Fallback />}>
        <LazyView />
      </Suspense>,
    );
    expect(fallbackRenders).toBe(0);
    expect(screen.getByText("Back online")).toBeTruthy();
  });

  it("preserves component state across re-renders after resolving inside startTransition", async () => {
    const pending = deferred<{ default: (props: { label: string }) => React.JSX.Element }>();
    function Counter({ label }: { label: string }) {
      const [count, setCount] = useState(0);
      return (
        <button type="button" onClick={() => setCount((c) => c + 1)}>
          {label}: {count}
        </button>
      );
    }
    const LazyCounter = lazyRetry(() => pending.promise);

    function Harness() {
      const [open, setOpen] = useState(false);
      const [label, setLabel] = useState("First");
      return (
        <>
          <button type="button" onClick={() => startTransition(() => setOpen(true))}>
            Open
          </button>
          <button type="button" onClick={() => setLabel("Second")}>
            Rename
          </button>
          <Suspense fallback={<p>Loading…</p>}>
            {open ? <LazyCounter label={label} /> : <p>Closed</p>}
          </Suspense>
        </>
      );
    }

    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    await act(async () => {
      pending.resolve({ default: Counter });
      await pending.promise;
    });

    const counterBtn = await screen.findByRole("button", { name: "First: 0" });
    fireEvent.click(counterBtn);
    expect(screen.getByRole("button", { name: "First: 1" })).toBeTruthy();

    // Parent re-render after `resolved` is populated must update in place without remounting
    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    expect(screen.getByRole("button", { name: "Second: 1" })).toBeTruthy();
  });

  it("forwards refs when preloaded and when loaded on demand", async () => {
    interface Handle {
      ping: () => string;
    }
    function Target({ label, ref }: { label: string; ref?: Ref<Handle> }) {
      useImperativeHandle(ref, () => ({ ping: () => `pong:${label}` }));
      return <p>{label} ready</p>;
    }

    const Preloaded = lazyRetry(async () => ({ default: Target }));
    await Preloaded.preload();
    const OnDemand = lazyRetry(async () => ({ default: Target }));

    const preloadedHandle: { current: Handle | null } = { current: null };
    const onDemandHandle: { current: Handle | null } = { current: null };

    function Host() {
      const refA = useRef<Handle | null>(null);
      const refB = useRef<Handle | null>(null);
      return (
        <>
          <Suspense fallback={null}>
            <Preloaded
              label="preloaded"
              ref={(h) => {
                refA.current = h;
                preloadedHandle.current = h;
              }}
            />
          </Suspense>
          <Suspense fallback={null}>
            <OnDemand
              label="on-demand"
              ref={(h) => {
                refB.current = h;
                onDemandHandle.current = h;
              }}
            />
          </Suspense>
        </>
      );
    }

    render(<Host />);
    expect(preloadedHandle.current?.ping()).toBe("pong:preloaded");
    await screen.findByText("on-demand ready");
    expect(onDemandHandle.current?.ping()).toBe("pong:on-demand");
  });
});

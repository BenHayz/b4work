import { type ComponentProps, type ComponentType, lazy, useRef } from "react";

let retryGeneration = 0;

/**
 * Re-arms failed lazy loaders before an ErrorBoundary retries or unmounts.
 * Mutating inside `.catch()` directly would cause an infinite Suspense loop under React's
 * `startTransition`, because React re-renders the transition from the parent when a lazy promise
 * rejects and would see a brand-new pending `lazy()` instance every time.
 */
export function resetLazyRetries(): void {
  retryGeneration += 1;
}

// biome-ignore lint/suspicious/noExplicitAny: matches React.lazy's own ComponentType<any> constraint
export type LazyRetryComponent<T extends ComponentType<any>> = ComponentType<ComponentProps<T>> & {
  /** Loads the module ahead of time so the first render does not suspend. */
  preload: () => Promise<void>;
  /** Whether the module has already resolved and can render synchronously. */
  isLoaded: () => boolean;
};

/**
 * Like `React.lazy`, but caches the resolved component so preloaded modules render synchronously
 * without hitting Suspense's 300ms fallback throttle, and lets an ErrorBoundary re-arm a failed
 * dynamic import (for example once B4Work starts again after being stopped) without breaking
 * React transitions.
 */
// biome-ignore lint/suspicious/noExplicitAny: matches React.lazy's own ComponentType<any> constraint
export function lazyRetry<T extends ComponentType<any>>(
  load: () => Promise<{ default: T }>,
): LazyRetryComponent<T> {
  let resolved: T | null = null;
  let pending: Promise<{ default: T }> | null = null;
  let failed = false;
  let builtAt = retryGeneration;

  const startLoad = (): Promise<{ default: T }> => {
    if (resolved) return Promise.resolve({ default: resolved });
    if (pending) return pending;
    const promise = load().then(
      (mod) => {
        resolved = mod.default;
        pending = null;
        return mod;
      },
      (error) => {
        pending = null;
        throw error;
      },
    );
    pending = promise;
    return promise;
  };

  const make = () =>
    lazy<T>(() =>
      startLoad().catch((error) => {
        failed = true;
        throw error;
      }),
    );

  let Current = make();

  // biome-ignore lint/correctness/noComponentHookFactories: lazyRetry is a module-level component factory like React.lazy
  function LazyRetry(props: ComponentProps<T>) {
    if (failed && builtAt !== retryGeneration) {
      failed = false;
      builtAt = retryGeneration;
      Current = make();
    }
    // Pin the element type per mounted instance so a component that started suspended on `Current`
    // (for example inside `startTransition`) is never unmounted and remounted on a later re-render
    // once `resolved` is cached.
    const elementRef = useRef<{ gen: number; Component: ComponentType<ComponentProps<T>> } | null>(
      null,
    );
    if (elementRef.current === null || elementRef.current.gen !== builtAt) {
      elementRef.current = {
        gen: builtAt,
        Component: (resolved ?? Current) as unknown as ComponentType<ComponentProps<T>>,
      };
    }
    const Component = elementRef.current.Component;
    return <Component {...props} />;
  }

  LazyRetry.preload = (): Promise<void> => startLoad().then(() => undefined);
  LazyRetry.isLoaded = (): boolean => resolved !== null;
  return LazyRetry;
}

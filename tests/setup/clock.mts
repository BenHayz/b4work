/**
 * Runs the tests as if it were noon on Tuesday 22 December 2026, the day their fixed dates assume.
 * The app works from today's date, so without this they fail on their own as that day passes, and
 * on some weekdays. Only the starting point is fixed: time still moves on normally.
 *
 * Unit tests load this through `vitest.config.ts`. The browser suite also loads it in the daemon it
 * starts and in the page, with the same offset so that all three agree.
 */
export const clockOffset = Number(
  process.env.TEST_CLOCK_OFFSET_MS ?? new Date(2026, 11, 22, 12).getTime() - Date.now(),
);

/** Its source is sent to the browser, so it must not use anything else from this file. */
export function shiftClock(offset: number): void {
  // A proxy rather than a subclass, so dates made by Node itself still pass `instanceof Date`.
  globalThis.Date = new Proxy(Date, {
    construct: (target, args, newTarget) =>
      Reflect.construct(target, args.length > 0 ? args : [target.now() + offset], newTarget),
    get: (target, key) => (key === "now" ? () => target.now() + offset : Reflect.get(target, key)),
  });
}

shiftClock(clockOffset);

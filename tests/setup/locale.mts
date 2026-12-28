/**
 * Pins unit tests to one time zone (UTC) and one locale (US English) so tests produce identical
 * results on every contributor's computer, from Honolulu to Auckland and in any system language.
 *
 * Individual tests that check time-zone or locale behavior set their own `process.env.TZ` or pass
 * an explicit locale argument (such as `"de-DE"` or `"en-CA"`), which always takes precedence.
 */

// Propagate to child processes spawned by CLI/MCP tests (Node reads LANG/LC_ALL at process start)
// and update the current process's time zone immediately.
process.env.TZ = "UTC";
process.env.LANG = "en_US.UTF-8";
process.env.LC_ALL = "en_US.UTF-8";

const TEST_LOCALE = "en-US";

// ICU caches the default process locale at Node startup, so mutating `process.env.LANG`/`LC_ALL`
// alone does not change `Intl.*(undefined)` or `Date.prototype.toLocale*(undefined)` inside the
// running worker. Default omitted locales to `en-US` while preserving any explicit locale argument.
const OriginalDateTimeFormat = Intl.DateTimeFormat;
Intl.DateTimeFormat = new Proxy(OriginalDateTimeFormat, {
  apply(target, thisArg, [locales, options]) {
    return Reflect.apply(target, thisArg, [locales ?? TEST_LOCALE, options]);
  },
  construct(target, [locales, options], newTarget) {
    return Reflect.construct(target, [locales ?? TEST_LOCALE, options], newTarget);
  },
});

const OriginalNumberFormat = Intl.NumberFormat;
Intl.NumberFormat = new Proxy(OriginalNumberFormat, {
  apply(target, thisArg, [locales, options]) {
    return Reflect.apply(target, thisArg, [locales ?? TEST_LOCALE, options]);
  },
  construct(target, [locales, options], newTarget) {
    return Reflect.construct(target, [locales ?? TEST_LOCALE, options], newTarget);
  },
});

const OriginalCollator = Intl.Collator;
Intl.Collator = new Proxy(OriginalCollator, {
  apply(target, thisArg, [locales, options]) {
    return Reflect.apply(target, thisArg, [locales ?? TEST_LOCALE, options]);
  },
  construct(target, [locales, options], newTarget) {
    return Reflect.construct(target, [locales ?? TEST_LOCALE, options], newTarget);
  },
});

for (const method of ["toLocaleDateString", "toLocaleTimeString", "toLocaleString"] as const) {
  const original = Date.prototype[method];
  Date.prototype[method] = function (
    this: Date,
    locales?: Intl.LocalesArgument,
    options?: Intl.DateTimeFormatOptions,
  ) {
    return original.call(this, locales ?? TEST_LOCALE, options);
  };
}

const originalNumberToLocaleString = Number.prototype.toLocaleString;
Number.prototype.toLocaleString = function (
  this: number,
  locales?: Intl.LocalesArgument,
  options?: Intl.NumberFormatOptions,
) {
  return originalNumberToLocaleString.call(this, locales ?? TEST_LOCALE, options);
};

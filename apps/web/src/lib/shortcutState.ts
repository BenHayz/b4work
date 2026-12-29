import { isPlainShortcutEvent, plainShortcutKey } from "./shortcuts.ts";

/** How long plain shortcuts wait after a focused field disappears, resetting while keys arrive. */
export const FIELD_GONE_QUIET_MS = 1000;

const MODIFIER_KEYS = new Set([
  "Shift",
  "Control",
  "Alt",
  "Meta",
  "AltGraph",
  "CapsLock",
  "NumLock",
  "ScrollLock",
  "Dead",
  "Process",
  "Unidentified",
]);

/** Whether `key` is a modifier/IME key alone that should not cancel chords or count as typed text. */
export function isModifierKey(key: string): boolean {
  return MODIFIER_KEYS.has(key);
}

let gChordUntilMs = 0;
const consumedChordEvents = new WeakSet<KeyboardEvent>();
const suppressedFieldGoneEvents = new WeakSet<KeyboardEvent>();
let trackedField: HTMLElement | null = null;
let fieldGoneUntilMs = 0;
let fieldTypingEpoch = 0;
let fieldObserver: MutationObserver | null = null;
let guardConsumers = 0;

interface InputOpening {
  token: number;
  untilMs: number;
  buffer: string;
  onCancel?: () => void;
  listener?: (event: KeyboardEvent) => void;
}

const DEFAULT_INPUT_OPENING_MS = 2_000;
let activeOpening: InputOpening | null = null;
let nextOpeningToken = 0;

function detachOpening(): void {
  if (!activeOpening) return;
  if (activeOpening.listener) {
    window.removeEventListener("keydown", activeOpening.listener, true);
  }
  activeOpening = null;
}

export function armGChord(windowMs = 800): void {
  gChordUntilMs = Date.now() + windowMs;
}

export function clearGChord(): void {
  gChordUntilMs = 0;
}

export function isGChordActive(): boolean {
  return gChordUntilMs > 0 && Date.now() <= gChordUntilMs;
}

export function markChordEventConsumed(e: KeyboardEvent): void {
  consumedChordEvents.add(e);
}

export function isChordEventConsumed(e: KeyboardEvent): boolean {
  return consumedChordEvents.has(e);
}

export function isFieldGoneSuppressed(e: KeyboardEvent): boolean {
  return suppressedFieldGoneEvents.has(e);
}

/** Monotonic counter bumped whenever a non-modifier key is typed into any editable field. */
export function getFieldTypingEpoch(): number {
  return fieldTypingEpoch;
}

/**
 * Guards against page shortcuts stealing letters while a search box, add dialog, or rich-text
 * editor is opening. When `captureKeys` is true, plain characters typed before the field focuses
 * are buffered so the field can consume them on mount via `consumeBufferedInput`.
 */
export function markInputOpening(options?: {
  timeoutMs?: number;
  captureKeys?: boolean;
  onCancel?: () => void;
}): number {
  clearGChord();
  clearTrackedEditableField();
  fieldGoneUntilMs = 0;
  if (activeOpening) {
    const previousCancel = activeOpening.onCancel;
    detachOpening();
    previousCancel?.();
  }
  const token = ++nextOpeningToken;
  const previousActive = document.activeElement;
  const opening: InputOpening = {
    token,
    untilMs: Date.now() + (options?.timeoutMs ?? DEFAULT_INPUT_OPENING_MS),
    buffer: "",
    onCancel: options?.onCancel,
  };
  if (options?.captureKeys) {
    const onKeyDown = (event: KeyboardEvent) => {
      if (activeOpening !== opening) return;
      if (Date.now() > opening.untilMs) {
        clearInputOpening(token);
        return;
      }
      // Once focus has already moved into a newly mounted text input, let keys flow natively.
      if (event.target !== previousActive && isEditableNode(event.target, true)) {
        return;
      }
      if (event.defaultPrevented || event.isComposing) return;
      if (event.key === "Escape" && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault();
        const cancel = opening.onCancel;
        clearInputOpening(token);
        cancel?.();
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === "Enter") {
        event.preventDefault();
        return;
      }
      if (event.key === "Backspace") {
        event.preventDefault();
        fieldTypingEpoch += 1;
        opening.buffer = opening.buffer.slice(0, -1);
        return;
      }
      if (event.key.length === 1) {
        event.preventDefault();
        fieldTypingEpoch += 1;
        opening.buffer += event.key;
      }
    };
    opening.listener = onKeyDown;
    window.addEventListener("keydown", onKeyDown, true);
  }
  activeOpening = opening;
  return token;
}

/** Ends the active input-opening guard (optionally only if it still matches `token`). */
export function clearInputOpening(token?: number): void {
  if (!activeOpening) return;
  if (token !== undefined && activeOpening.token !== token) return;
  detachOpening();
}

/**
 * Ends an opening editor that unmounted unexpectedly (e.g. its item was deleted before the editor
 * finished loading). If keys had already been typed into it, arms the disappearing-field cooldown.
 */
export function abortInputOpening(token?: number): void {
  if (!activeOpening) return;
  if (token !== undefined && activeOpening.token !== token) return;
  const hadTyped = activeOpening.buffer.length > 0;
  detachOpening();
  if (hadTyped) armFieldGoneCooldown();
}

/** Whether a target text input or dialog is currently mounting and about to take focus. */
export function isInputOpening(): boolean {
  if (!activeOpening) return false;
  if (Date.now() > activeOpening.untilMs) {
    detachOpening();
    return false;
  }
  return true;
}

/** Consumes any letters typed while the input was opening and clears the guard. */
export function consumeBufferedInput(token?: number): string {
  if (!activeOpening) return "";
  if (token !== undefined && activeOpening.token !== token) return "";
  const expired = Date.now() > activeOpening.untilMs;
  const text = expired ? "" : activeOpening.buffer;
  detachOpening();
  return text;
}

const NON_TEXT_INPUT_TYPES = new Set([
  "checkbox",
  "radio",
  "button",
  "submit",
  "reset",
  "range",
  "color",
  "file",
]);

const EDITABLE_ROLES =
  '[role="combobox"], [role="textbox"], [role="searchbox"], [role="spinbutton"], [role="listbox"]';

function asElement(node: EventTarget | null): HTMLElement | null {
  if (node instanceof HTMLElement) return node;
  if (node instanceof Node) return node.parentElement;
  return null;
}

function getEditableNode(node: EventTarget | null, allowNonTextInput = false): HTMLElement | null {
  const el = asElement(node);
  if (!el?.isConnected) return null;
  const tag = el.tagName.toLowerCase();
  if (tag === "textarea" || tag === "select") {
    return (el as HTMLTextAreaElement | HTMLSelectElement).disabled ? null : el;
  }
  if (tag === "input") {
    if ((el as HTMLInputElement).disabled) return null;
    if (allowNonTextInput) {
      const inputType = ((el as HTMLInputElement).type || "text").toLowerCase();
      if (NON_TEXT_INPUT_TYPES.has(inputType)) return null;
    }
    return el;
  }
  if (el.isContentEditable) {
    let host = el;
    while (host.parentElement?.isContentEditable) host = host.parentElement;
    return host;
  }
  return el.closest<HTMLElement>(
    `[contenteditable]:not([contenteditable='false']), ${EDITABLE_ROLES}`,
  );
}

function isEditableNode(node: EventTarget | null, allowNonTextInput = false): boolean {
  return getEditableNode(node, allowNonTextInput) !== null;
}

function isFieldGone(el: HTMLElement): boolean {
  if (!el.isConnected) return true;
  if (
    "disabled" in el &&
    (el as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement).disabled
  ) {
    return true;
  }
  return false;
}

function stopFieldObserver(): void {
  fieldObserver?.disconnect();
  fieldObserver = null;
}

function armFieldGoneCooldown(now = Date.now()): void {
  fieldGoneUntilMs = Math.max(fieldGoneUntilMs, now + FIELD_GONE_QUIET_MS);
  clearGChord();
}

/**
 * Stops watching the current field, e.g. when a picker or modal closes on purpose.
 * When `within` is passed, only clears if the tracked field lives inside that container.
 */
export function clearTrackedEditableField(within?: Node | null): void {
  if (within && (!trackedField || !within.contains(trackedField))) return;
  trackedField = null;
  stopFieldObserver();
}

function trackField(el: HTMLElement): void {
  trackedField = el;
  fieldGoneUntilMs = 0;
  if (!fieldObserver && typeof MutationObserver !== "undefined" && document.body) {
    fieldObserver = new MutationObserver(() => {
      if (trackedField && isFieldGone(trackedField)) {
        armFieldGoneCooldown();
        clearTrackedEditableField();
      }
    });
    fieldObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["disabled"],
    });
  }
}

function onGuardFocusIn(e: FocusEvent): void {
  if (trackedField && isFieldGone(trackedField)) {
    armFieldGoneCooldown();
    clearTrackedEditableField();
  }
  const editable = getEditableNode(e.target, true);
  if (editable) {
    trackField(editable);
  } else if (trackedField) {
    clearTrackedEditableField();
  }
}

function onGuardFocusOut(e: FocusEvent): void {
  const left = trackedField;
  if (!left) return;
  if (e.target !== left && !(e.target instanceof Node && left.contains(e.target))) return;
  queueMicrotask(() => {
    if (trackedField !== left) return;
    if (isFieldGone(left)) {
      armFieldGoneCooldown();
      clearTrackedEditableField();
    } else if (document.activeElement !== left && !left.contains(document.activeElement)) {
      clearTrackedEditableField();
    }
  });
}

function onGuardPointerDown(e: Event): void {
  if (trackedField && isFieldGone(trackedField)) {
    armFieldGoneCooldown();
    clearTrackedEditableField();
    return;
  }
  if (trackedField && e.target instanceof Node && !trackedField.contains(e.target)) {
    clearTrackedEditableField();
  }
}

function onGuardKeyDownCapture(e: KeyboardEvent): void {
  const editable = getEditableNode(e.target, true) ?? getEditableNode(document.activeElement, true);
  if (editable) {
    if (MODIFIER_KEYS.has(e.key)) return;
    if (
      !e.metaKey &&
      !e.ctrlKey &&
      !e.altKey &&
      (e.key === "Enter" || e.key === "Escape" || e.key === "Tab")
    ) {
      if (e.key === "Enter") fieldTypingEpoch += 1;
      clearTrackedEditableField();
      // In multiline fields (notes, pages, comments), Enter inserts a newline and keeps focus in
      // the same field; re-track it once the event finishes so a later deletion still arms the guard.
      if (e.key === "Enter") {
        queueMicrotask(() => {
          if (
            !trackedField &&
            !isFieldGone(editable) &&
            (document.activeElement === editable || editable.contains(document.activeElement))
          ) {
            trackField(editable);
          }
        });
      }
    } else {
      fieldTypingEpoch += 1;
      trackField(editable);
    }
    return;
  }

  if (trackedField) {
    const gone = isFieldGone(trackedField);
    if (gone) armFieldGoneCooldown();
    if (
      gone ||
      (document.activeElement !== trackedField && !trackedField.contains(document.activeElement))
    ) {
      clearTrackedEditableField();
    }
  }

  const now = Date.now();
  if (fieldGoneUntilMs > 0 && now > fieldGoneUntilMs) {
    fieldGoneUntilMs = 0;
  }
  if (fieldGoneUntilMs > 0 && now <= fieldGoneUntilMs) {
    const isPlain = isPlainShortcutEvent(e);
    if (!isPlain || MODIFIER_KEYS.has(e.key) || e.key === "Escape" || e.key === "Tab") return;
    fieldGoneUntilMs = now + FIELD_GONE_QUIET_MS;
    suppressedFieldGoneEvents.add(e);
    clearGChord();
    return;
  }

  // End an armed "G then ..." chord immediately on any non-modifier key that isn't a letter/digit
  // (e.g. a space in "going to" must not leave G waiting for "t").
  if (isGChordActive() && !MODIFIER_KEYS.has(e.key)) {
    const plainKey = plainShortcutKey(e);
    if (!plainKey || !/^[a-z0-9]$/.test(plainKey)) {
      clearGChord();
    }
  }
}

/**
 * Watches focused text and select fields while any shortcut listener is mounted. When one goes away
 * unexpectedly, plain single-key shortcuts wait until a quiet second passes after the last key.
 */
export function acquireShortcutFieldGuard(): () => void {
  guardConsumers += 1;
  if (guardConsumers === 1) {
    document.addEventListener("focusin", onGuardFocusIn, true);
    document.addEventListener("focusout", onGuardFocusOut, true);
    document.addEventListener("pointerdown", onGuardPointerDown, true);
    document.addEventListener("click", onGuardPointerDown, true);
    window.addEventListener("keydown", onGuardKeyDownCapture, true);
    const active = getEditableNode(document.activeElement, true);
    if (active) trackField(active);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    guardConsumers = Math.max(0, guardConsumers - 1);
    if (guardConsumers === 0) {
      document.removeEventListener("focusin", onGuardFocusIn, true);
      document.removeEventListener("focusout", onGuardFocusOut, true);
      document.removeEventListener("pointerdown", onGuardPointerDown, true);
      document.removeEventListener("click", onGuardPointerDown, true);
      window.removeEventListener("keydown", onGuardKeyDownCapture, true);
      clearTrackedEditableField();
      fieldGoneUntilMs = 0;
    }
  };
}

export function resetShortcutStateForTests(): void {
  clearGChord();
  clearInputOpening();
  clearTrackedEditableField();
  fieldGoneUntilMs = 0;
  fieldTypingEpoch = 0;
}

export function isEditableElement(target: EventTarget | null): boolean {
  return (
    isInputOpening() ||
    isEditableNode(target, false) ||
    isEditableNode(document.activeElement, false)
  );
}

/**
 * Like `isEditableElement`, but allows non-text `<input>` controls (e.g. table row checkboxes
 * or radio toggles) so global `⌘Z` / `⌘⇧Z` still works when a selection checkbox has focus.
 */
export function isTextEditableElement(target: EventTarget | null): boolean {
  return (
    isInputOpening() || isEditableNode(target, true) || isEditableNode(document.activeElement, true)
  );
}

export function isModalOrDialogOpen(): boolean {
  return Boolean(
    document.querySelector(
      'dialog[open], [role="menu"], [role="dialog"]:not([data-item-panel]), [role="listbox"], [aria-modal="true"]:not([data-item-panel])',
    ),
  );
}

/** Whether the desktop in-page find bar is open. Escape closes it before panels or selections. */
export function isFindBarOpen(): boolean {
  return document.querySelector("[data-find-bar]") !== null;
}

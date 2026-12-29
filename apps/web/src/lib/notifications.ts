import type { Alert } from "@b4work/contracts";
import { useSyncExternalStore } from "react";
import { pushToast } from "./toast.tsx";
import { readStored, writeStored } from "./useStoredState.ts";

// Notifications on the user's computer. They come from the browser, so each browser has its own
// setting, and B4Work has to be open in it.

const CHOICE_KEY = "b4work-notifications";

/** Lets the window that the user looks at go first. */
const HEAD_START_MS = 300;
/** Browsers let the timers of hidden windows wait a little. */
const LAST_WINDOW_AFTER_MS = 10_000;

/** A message inside the app has less room than one from the computer. */
const MAX_TOAST_TEXT = 160;

/**
 * "new" until the user has chosen, and "blocked" when they want notifications but their browser
 * doesn't let B4Work send any.
 */
export type NotificationState = "new" | "off" | "on" | "blocked" | "unavailable";

/** Browsers on phones have notifications that only another part of a website may send. */
let isRefused = false;

function readState(): NotificationState {
  if (isRefused || !window.isSecureContext || !("Notification" in window)) return "unavailable";
  const choice = readStored(CHOICE_KEY);
  if (choice !== true) return choice === false ? "off" : "new";
  return Notification.permission === "granted" ? "on" : "blocked";
}

/** True only when this browser context has notifications actively enabled and granted. */
export function canReceiveAlerts(): boolean {
  return readState() === "on";
}

const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  // Another window can change it, and so can the browser's own settings
  window.addEventListener("storage", listener);
  window.addEventListener("focus", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
    window.removeEventListener("focus", listener);
  };
}

export function useNotificationState(): NotificationState {
  return useSyncExternalStore(subscribe, readState);
}

function choose(wanted: boolean): void {
  writeStored(CHOICE_KEY, wanted);
  for (const listener of listeners) listener();
}

/** Has to follow a click, because browsers only ask for permission then. */
export async function turnOnNotifications(): Promise<void> {
  const permission =
    Notification.permission === "default"
      ? await Notification.requestPermission()
      : Notification.permission;
  // Still "default" when the user closed the question without an answer
  if (permission === "default") return;
  choose(true);
  showExample();
}

export function turnOffNotifications(): void {
  choose(false);
}

export function showExample(): void {
  if (readState() !== "on") return;
  showOnComputer({
    topic: "example",
    title: "Notifications are on",
    text: "This is how B4Work tells you when something needs you.",
  });
}

type Message = Pick<Alert, "topic" | "title" | "text">;

const shown = new Map<string, Notification>();

function showOnComputer({ topic, title, text }: Message, open?: () => void): void {
  let notification: Notification;
  try {
    notification = new Notification(title, { body: text, tag: topic, icon: "/icon-192.png" });
  } catch {
    isRefused = true;
    for (const listener of listeners) listener();
    return;
  }
  notification.onclick = () => {
    window.focus();
    void window.b4workDesktop?.showWindow(); // It may be closed
    notification.close();
    open?.();
  };
  shown.set(topic, notification);
}

function showInApp({ topic, title, text }: Message, open?: () => void): void {
  let message = text ? `${title}: ${text}` : title;
  if (message.length > MAX_TOAST_TEXT) {
    message = message.slice(0, MAX_TOAST_TEXT).replace(/\s+\S*$/, "…");
  }
  pushToast({
    tone: "info",
    topic,
    message,
    ...(open ? { actionLabel: "Open", onAction: open } : {}),
  });
}

const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/**
 * For what every open window finds out at the same time: only one of them does something about it,
 * and that is the one that the user looks at, if there is one.
 */
export async function inOneWindow(name: string, run: () => void): Promise<void> {
  if (!document.hasFocus()) await wait(HEAD_START_MS);
  // Browsers only have locks at a secure address
  if (!navigator.locks) return run();
  await navigator.locks.request(name, { ifAvailable: true }, async (lock) => {
    if (!lock) return;
    run();
    await wait(LAST_WINDOW_AFTER_MS);
  });
}

/** Tells the user in the app while they look at it, or else on their computer. */
export async function tellUser(alert: Message & Pick<Alert, "id">, open?: () => void) {
  if (readState() !== "on") return;
  await inOneWindow(`alert:${alert.id}`, () => {
    if (document.hasFocus()) showInApp(alert, open);
    else showOnComputer(alert, open);
  });
}

/** Once the user has dealt with it in the app. */
export function takeBackNotification(topic: string): void {
  shown.get(topic)?.close();
  shown.delete(topic);
}

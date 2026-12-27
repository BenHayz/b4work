import { type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useWarnBeforeUnload } from "../lib/beforeUnload.ts";
import { BidiSentence } from "./BidiText.tsx";
import { SECONDARY_BUTTON } from "./buttonStyles.ts";
import { useModal } from "./useModal.ts";

/** A question or form on top of everything else. Stop rendering it in `onClose`. */
export function Dialog(props: {
  title: string;
  /** What it is about, such as the title of an item. */
  about?: string;
  children: ReactNode;
  /** The buttons after the one that closes the dialog. */
  actions?: ReactNode;
  /** "Cancel", if it says nothing else. */
  closeLabel?: string;
  /** Hides the page behind it, so that nothing there distracts. */
  hidesPage?: boolean;
  /** Makes room for two columns. */
  wide?: boolean;
  /** Takes most of the window, for a picture. */
  full?: boolean;
  /** Something is happening that can't be stopped, so the dialog stays open. */
  busy?: boolean;
  /** Whether closing would drop changes that aren't saved yet. */
  dirty?: boolean;
  onClose: () => void;
}) {
  const { ref, onClose } = useModal(props.onClose);
  const titleId = useId();
  const aboutId = useId();
  const [isConfirmingClose, setIsConfirmingClose] = useState(false);
  const keepEditingRef = useRef<HTMLButtonElement | null>(null);
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const confirmingClose = isConfirmingClose && Boolean(props.dirty) && !props.busy;

  useWarnBeforeUnload(Boolean(props.dirty));

  useEffect(() => {
    if (confirmingClose) keepEditingRef.current?.focus();
  }, [confirmingClose]);

  useEffect(() => {
    if (!props.dirty) setIsConfirmingClose(false);
  }, [props.dirty]);

  useLayoutEffect(() => {
    // The browser scrolls to the first button, which can be at the end
    if (ref.current) ref.current.scrollTop = 0;
  }, [ref]);

  function startConfirmingClose(): void {
    if (!isConfirmingClose) {
      const active = document.activeElement;
      returnFocusRef.current =
        active instanceof HTMLElement && ref.current?.contains(active) ? active : null;
    }
    setIsConfirmingClose(true);
  }

  function keepEditing(): void {
    setIsConfirmingClose(false);
    const target = returnFocusRef.current;
    returnFocusRef.current = null;
    queueMicrotask(() => {
      if (target?.isConnected && ref.current?.contains(target)) target.focus();
      else cancelButtonRef.current?.focus();
    });
  }

  function requestClose(): void {
    if (props.busy) return;
    if (props.dirty) {
      startConfirmingClose();
      return;
    }
    ref.current?.close();
  }

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      aria-describedby={props.about === undefined ? undefined : aboutId}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        if (props.busy) {
          event.preventDefault();
          return;
        }
        if (props.dirty) {
          event.preventDefault();
          startConfirmingClose();
        }
      }}
      onCancel={(event) => {
        if (props.busy) {
          event.preventDefault();
          return;
        }
        if (props.dirty) {
          event.preventDefault();
          startConfirmingClose();
        }
      }}
      onChange={() => {
        if (isConfirmingClose) setIsConfirmingClose(false);
      }}
      onClose={onClose}
      className={`m-auto max-h-[85dvh] w-[calc(100vw-2rem)] overflow-y-auto rounded-2xl border border-border-strong bg-surface-elevated p-5 text-ink-primary shadow-[0_24px_64px_-16px_rgba(0,0,0,0.65)] ${
        props.full
          ? "max-w-5xl"
          : props.wide
            ? "max-w-2xl"
            : props.hidesPage
              ? "max-w-lg"
              : "max-w-md"
      } ${props.hidesPage ? "backdrop:bg-surface-base" : "backdrop:bg-black/65 backdrop:backdrop-blur-[2px]"}`}
    >
      <h2 id={titleId} className="text-base font-semibold">
        <BidiSentence text={props.title} />
      </h2>
      <div className="mt-2 space-y-3 text-sm leading-relaxed text-ink-secondary">
        {props.about !== undefined && (
          <p id={aboutId} className="b4-bidi break-words text-ink-primary">
            {props.about}
          </p>
        )}
        {props.children}
      </div>
      {confirmingClose ? (
        <div className="mt-5 flex flex-wrap items-center justify-end gap-2 rounded-lg border border-border-subtle bg-surface-card px-3 py-2.5 text-xs">
          <p className="mr-auto font-medium text-ink-primary">Close without saving?</p>
          <button
            ref={keepEditingRef}
            type="button"
            onClick={keepEditing}
            className={SECONDARY_BUTTON}
          >
            Keep editing
          </button>
          <button
            type="button"
            onClick={() => ref.current?.close()}
            className={`${SECONDARY_BUTTON} text-danger`}
          >
            Discard
          </button>
        </div>
      ) : (
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <button
            ref={cancelButtonRef}
            type="button"
            disabled={props.busy}
            onClick={requestClose}
            className={SECONDARY_BUTTON}
          >
            {props.closeLabel ?? "Cancel"}
          </button>
          {props.actions}
        </div>
      )}
    </dialog>
  );
}

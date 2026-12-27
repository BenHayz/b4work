import { type SyntheticEvent, useLayoutEffect, useRef } from "react";
import { clearTrackedEditableField } from "../lib/shortcutState.ts";

let openModals = 0;

/** Whether something covers the page that has to be answered or closed first. */
export function isModalOpen(): boolean {
  return openModals > 0;
}

/**
 * Shows a `<dialog>` on top of everything else, for as long as it is rendered. The browser keeps the
 * keyboard inside it, closes it on Escape, and puts the focus back afterwards.
 */
export function useModal(onClose: () => void) {
  const ref = useRef<HTMLDialogElement | null>(null);
  const isShown = useRef(false);

  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    dialog.showModal();
    isShown.current = true;
    openModals += 1;
    return () => {
      openModals -= 1;
      isShown.current = false;
      clearTrackedEditableField(dialog);
      dialog.close(); // Only this puts the focus back, taking it off the page doesn't
    };
  }, []);

  return {
    ref,
    /** For the `<dialog>`. A dialog inside of it, or its own cleanup, doesn't count. */
    onClose: (event: SyntheticEvent<HTMLDialogElement>): void => {
      if (isShown.current && !event.currentTarget.open) {
        clearTrackedEditableField(event.currentTarget);
        onClose();
      }
    },
  };
}

import { useEffect, useRef, useState } from "react";
import { pushToast } from "../lib/toast.tsx";

interface Draft {
  text: string;
  /** What the field said when someone began to type. */
  start: string;
}

/**
 * A text that is saved once someone is done with it, also when they leave the page or close it. Only
 * what they have typed counts, so that it can't bring back what someone else has changed.
 */
export function useSavedText(options: {
  value: string;
  /** Soft character limit: keeps over-long drafts in the field and refuses to save until trimmed. */
  limit?: number;
  onSave: (text: string) => Promise<unknown>;
  /**
   * For a text that takes a while to write. When it can't be saved it stays, and is tried again the
   * next time. This gets to know why, and `null` once that is over, so `onSave` shows no message.
   */
  onProblem?: (message: string | null) => void;
}) {
  const { value } = options;
  const [shown, setShown] = useState<string | null>(null);
  const draftRef = useRef<Draft | null>(null);
  const isGoneRef = useRef(false);
  const optionsRef = useRef(options);
  useEffect(() => {
    optionsRef.current = options;
  });

  function finish(): void {
    const draft = draftRef.current;
    if (!draft) {
      setShown(null);
      return;
    }
    const trimmed = draft.text.trim();
    const { limit, onSave, onProblem } = optionsRef.current;
    if (limit !== undefined && trimmed.length > limit) {
      return;
    }
    draftRef.current = null;
    if (trimmed === draft.start.trim()) {
      setShown(null);
      return;
    }
    onSave(trimmed).then(
      () => {
        if (draftRef.current) return;
        setShown(null);
        onProblem?.(null);
      },
      (error: Error) => {
        if (draftRef.current) return;
        // Every failed change already shows a message, unless there is a better place for it
        if (!onProblem) {
          setShown(null);
          return;
        }
        draftRef.current = draft;
        if (isGoneRef.current) pushToast({ tone: "error", message: error.message });
        else onProblem(error.message);
      },
    );
  }

  const finishRef = useRef(finish);
  useEffect(() => {
    const onHide = () => finishRef.current();
    window.addEventListener("pagehide", onHide);
    isGoneRef.current = false;
    return () => {
      window.removeEventListener("pagehide", onHide);
      isGoneRef.current = true;
      finishRef.current();
    };
  }, []);

  return {
    text: shown ?? value,
    change: (text: string) => {
      draftRef.current = { text, start: draftRef.current?.start ?? shown ?? value };
      setShown(text);
      options.onProblem?.(null);
    },
    /** Forgets what someone typed since they came here. */
    cancel: () => {
      draftRef.current = null;
      options.onProblem?.(null);
    },
    finish,
  };
}

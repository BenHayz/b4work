import { type ReactNode, useId } from "react";
import { Dialog } from "./Dialog.tsx";
import { PRIMARY_BUTTON } from "./buttonStyles.ts";

/** A dialog with a form. It says itself what goes wrong, because it covers messages. */
export function FormDialog(props: {
  title: string;
  /** What it is about, such as the title of an item. */
  about?: string;
  /** On the button that sends the form. */
  submitLabel: string;
  isComplete: boolean;
  /** What the form does. The dialog stays open until that is done. */
  change: { isPending: boolean; error: Error | null };
  /** Makes room for two columns. */
  wide?: boolean;
  /** Whether closing would drop changes that aren't saved yet. */
  dirty?: boolean;
  onSubmit: () => void;
  onClose: () => void;
  children: ReactNode;
}) {
  const { change, isComplete } = props;
  const formId = useId();
  const canSubmit = isComplete && !change.isPending;
  return (
    <Dialog
      title={props.title}
      about={props.about}
      wide={props.wide}
      busy={change.isPending}
      dirty={props.dirty}
      onClose={props.onClose}
      actions={
        <button type="submit" form={formId} disabled={!canSubmit} className={PRIMARY_BUTTON}>
          {props.submitLabel}
        </button>
      }
    >
      <form
        id={formId}
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (canSubmit) props.onSubmit();
        }}
      >
        {props.children}
      </form>
      {change.error && (
        <p role="alert" className="text-danger">
          {change.error.message}
        </p>
      )}
    </Dialog>
  );
}

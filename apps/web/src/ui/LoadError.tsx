import { SECONDARY_BUTTON } from "./buttonStyles.ts";

/** Takes the place of something that could not be loaded. */
export function LoadError(props: { message: string; onRetry: () => void }) {
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-3 p-4 text-sm text-danger"
    >
      <span>{props.message}</span>
      <button type="button" onClick={props.onRetry} className={SECONDARY_BUTTON}>
        Try again
      </button>
    </div>
  );
}

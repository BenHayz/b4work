import { X } from "lucide-react";
import { type ReactNode, type Ref, useId } from "react";
import { TOOL_BUTTON } from "../ui/buttonStyles.ts";

const NAME = "py-1.25 text-xs text-ink-secondary pointer-coarse:py-2.25";

/** The name of a value, and the value next to it. */
export function Field(props: {
  label: string;
  /** What the name belongs to gets this id. A group of buttons has its own name instead. */
  children: ReactNode | ((id: string) => ReactNode);
}) {
  const { label, children } = props;
  const id = useId();
  const isLabel = typeof children === "function";
  return (
    <div className="group/field grid grid-cols-[6.5rem_minmax(0,1fr)]">
      {isLabel ? (
        <label htmlFor={id} className={NAME}>
          {label}
        </label>
      ) : (
        <span className={NAME}>{label}</span>
      )}
      <div className="flex min-w-0 flex-col justify-center">
        {isLabel ? children(id) : children}
      </div>
    </div>
  );
}

/** Takes away the value of a field. With a mouse, it stays out of sight until someone gets there. */
export function ClearButton(props: {
  ref?: Ref<HTMLButtonElement>;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      ref={props.ref}
      type="button"
      aria-label={props.label}
      title="Clear"
      onClick={props.onClick}
      className={`${TOOL_BUTTON} opacity-0 group-hover/field:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100`}
    >
      <X className="h-3.5 w-3.5" />
    </button>
  );
}

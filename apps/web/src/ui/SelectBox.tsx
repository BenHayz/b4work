/**
 * Adds an item to the selection. It only shows when the pointer or the keyboard gets to the item, or
 * while items are being selected. The item around it needs the class `group`.
 */
export function SelectBox(props: {
  title: string;
  checked: boolean;
  /** Items are being selected, so every box shows. */
  selecting: boolean;
  onToggle: (shiftKey: boolean) => void;
}) {
  return (
    <input
      type="checkbox"
      aria-label={`Select "${props.title}"`}
      checked={props.checked}
      onChange={() => {}}
      onClick={(e) => {
        e.stopPropagation();
        props.onToggle(e.shiftKey);
      }}
      className={`relative z-10 h-4 w-4 shrink-0 cursor-pointer accent-accent transition-opacity pointer-coarse:h-5 pointer-coarse:w-5 ${
        props.selecting
          ? ""
          : "opacity-0 focus-visible:opacity-100 group-hover:opacity-100 pointer-coarse:hidden"
      }`}
    />
  );
}

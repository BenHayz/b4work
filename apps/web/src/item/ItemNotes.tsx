import type { Item, SpaceWithMeta } from "@b4work/contracts";
import { useEditableText } from "../editor/useEditableText.tsx";
import { Section } from "../ui/Section.tsx";

/** The notes of an item, which are written like a page. */
export function ItemNotes(props: {
  value: string;
  onChange: (value: string) => void;
  /** Saves right away, rather than after a pause. */
  onSave: () => unknown;
  todayKey: string;
  itemId?: string;
  spaceId: string | null;
  spaces?: readonly SpaceWithMeta[];
  /** Leave it out where Pages is off, so that [[Page]] stays plain text. */
  onOpenPage?: (title: string) => void;
  onOpenItem: (id: string) => void;
  onToggleItem?: (item: Item) => void;
}) {
  const { text, tools } = useEditableText({
    ...props,
    label: "Notes",
    placeholder: "Add notes…",
    startLabel: "Add notes",
    editLabel: "Edit notes",
    onLeave: () => {
      void Promise.resolve(props.onSave()).catch(() => {});
    },
  });
  return (
    <Section
      title="Notes"
      action={
        <div className="flex min-w-0 items-center gap-1 pointer-coarse:min-h-9 [&>output]:order-first">
          {tools}
        </div>
      }
    >
      {text}
    </Section>
  );
}

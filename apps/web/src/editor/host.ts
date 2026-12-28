import { Extension } from "@tiptap/core";

/** What the editor asks of the page around it. Without one of these, the editor does without it. */
export interface EditorHost {
  placeholder?: string;
  onChange?: (markdown: string) => void;
  onOpenPage?: (target: string) => void;
  onJumpHeading?: (heading: string) => boolean;
  onOpenItem?: (id: string) => void;
  /** Called when a user toggles a checklist box on a line linked to an item mention. */
  onToggleLinkedItem?: (mentionId: string, checked: boolean) => void;
  onSave?: () => void;
  onEditLink?: () => void;
  /** For the selected picture */
  onOpenPicture?: () => void;
}

declare module "@tiptap/core" {
  interface Storage {
    host: { current: EditorHost };
  }
}

/** Keeps the callbacks of the page where all parts of the editor can find the latest ones. */
export const HostExtension = Extension.create({
  name: "host",
  addStorage(): { current: EditorHost } {
    return { current: {} };
  },
});

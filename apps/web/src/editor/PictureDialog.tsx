import { readFileAddress } from "@b4work/contracts/files";
import type { Editor } from "@tiptap/core";
import { ImageUp } from "lucide-react";
import { type FormEvent, useId, useState } from "react";
import { completeAddress } from "../lib/addresses.ts";
import { chooseFiles } from "../lib/files.ts";
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { Dialog } from "../ui/Dialog.tsx";
import { FIELD } from "../ui/fieldStyles.ts";
import { insertFiles } from "./files.ts";
import { savePicture, selectedPicture } from "./pictures.ts";

/** Adds a picture, or changes the selected one. */
export function PictureDialog({ editor, onClose }: { editor: Editor; onClose: () => void }) {
  const formId = useId();
  const [picture] = useState(() => selectedPicture(editor.state));
  const [address, setAddress] = useState(picture?.address ?? "");
  const [description, setDescription] = useState(picture?.description ?? "");
  const [isWrong, setIsWrong] = useState(false);
  /** From this computer, so its address says nothing to people */
  const isOwn = readFileAddress(address) !== null;

  function save(event: FormEvent) {
    event.preventDefault();
    if (savePicture(editor, completeAddress(address), description.trim())) onClose();
    else setIsWrong(true);
  }

  async function choose() {
    const files = await chooseFiles({ accept: "image/*" });
    if (files.length === 0) return;
    onClose();
    void insertFiles(editor, files);
  }

  return (
    <Dialog
      title={picture ? "Edit picture" : "Add a picture"}
      onClose={onClose}
      actions={
        <button type="submit" form={formId} className={PRIMARY_BUTTON}>
          Save
        </button>
      }
    >
      <form id={formId} onSubmit={save} className="space-y-3">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs">
          <button type="button" onClick={() => void choose()} className={SECONDARY_BUTTON}>
            <ImageUp className="h-3.5 w-3.5" />
            {picture ? "Choose another..." : "Choose on this computer..."}
          </button>
          {!picture && "You can also paste or drop a picture into the text."}
        </div>
        {!isOwn && (
          <label className="block space-y-1 text-xs">
            <span>{picture ? "Address of the picture" : "Or its address on the web"}</span>
            <input
              required
              dir="ltr"
              value={address}
              onChange={(event) => {
                setAddress(event.target.value);
                setIsWrong(false);
              }}
              placeholder="https://example.com/picture.png"
              className={FIELD}
            />
          </label>
        )}
        <label className="block space-y-1 text-xs">
          <span>What it shows, for people who cannot see it</span>
          <input
            dir="auto"
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            className={FIELD}
          />
        </label>
        {isWrong && (
          <p role="alert" className="text-xs text-danger">
            A picture needs a web address, such as https://example.com/picture.png.
          </p>
        )}
      </form>
    </Dialog>
  );
}

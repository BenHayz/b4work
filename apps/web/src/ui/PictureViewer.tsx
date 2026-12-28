import { isAllowedPictureAddress, missingPicture, scrubUrlControlChars } from "../lib/files.ts";
import { SECONDARY_BUTTON } from "./buttonStyles.ts";
import { Dialog } from "./Dialog.tsx";

export interface ShownPicture {
  address: string;
  description: string;
}

/** Shows a picture as large as the window allows. */
export function PictureViewer(props: { picture: ShownPicture; onClose: () => void }) {
  const { description } = props.picture;
  const address = scrubUrlControlChars(props.picture.address);
  const allowed = isAllowedPictureAddress(address);
  return (
    <Dialog
      full
      title={description || "Picture"}
      closeLabel="Close"
      onClose={props.onClose}
      actions={
        allowed ? (
          <a
            href={address}
            target="_blank"
            rel="noopener noreferrer"
            referrerPolicy="no-referrer"
            className={SECONDARY_BUTTON}
          >
            Open the original
          </a>
        ) : undefined
      }
    >
      {allowed ? (
        <img
          src={address}
          alt={description}
          referrerPolicy="no-referrer"
          className="mx-auto max-h-[62dvh] max-w-full rounded-md not-forced-colors:bg-picture-backdrop forced-colors:bg-transparent"
        />
      ) : (
        <p className="text-sm text-ink-secondary">{missingPicture("", description)}</p>
      )}
    </Dialog>
  );
}

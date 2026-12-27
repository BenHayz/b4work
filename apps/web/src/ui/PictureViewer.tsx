import { SECONDARY_BUTTON } from "./buttonStyles.ts";
import { Dialog } from "./Dialog.tsx";

export interface ShownPicture {
  address: string;
  description: string;
}

/** Shows a picture as large as the window allows. */
export function PictureViewer(props: { picture: ShownPicture; onClose: () => void }) {
  const { address, description } = props.picture;
  return (
    <Dialog
      full
      title={description || "Picture"}
      closeLabel="Close"
      onClose={props.onClose}
      actions={
        <a
          href={address}
          target="_blank"
          rel="noopener noreferrer"
          referrerPolicy="no-referrer"
          className={SECONDARY_BUTTON}
        >
          Open the original
        </a>
      }
    >
      <img
        src={address}
        alt={description}
        referrerPolicy="no-referrer"
        className="mx-auto max-h-[62dvh] max-w-full rounded-md"
      />
    </Dialog>
  );
}

import type { Item, SpaceWithMeta } from "@b4work/contracts";
import { Bidi } from "./BidiText.tsx";
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from "./buttonStyles.ts";
import { Dialog } from "./Dialog.tsx";

/**
 * Shown when a user clicks `[[Title]]` and no page with that title exists, but an item does.
 */
export function PageOrItemDialog(props: {
  choice: { title: string; item: Item } | null;
  spaces: readonly SpaceWithMeta[];
  isCreatingPage?: boolean;
  onMakePage: () => void;
  onLinkItem: () => void;
  onClose: () => void;
}) {
  const { choice } = props;
  if (!choice) return null;
  const spaceName = props.spaces.find(({ space }) => space.id === choice.item.spaceId)?.space.name;

  return (
    <Dialog
      title="Make a page, or link to the item?"
      onClose={props.onClose}
      actions={
        <>
          <button
            type="button"
            disabled={props.isCreatingPage}
            onClick={props.onMakePage}
            className={SECONDARY_BUTTON}
          >
            Make a page
          </button>
          <button type="button" onClick={props.onLinkItem} className={PRIMARY_BUTTON}>
            Link to the item
          </button>
        </>
      }
    >
      <p>
        There is no page called “<Bidi>{choice.title}</Bidi>”, but there is an item with that title
        {spaceName ? (
          <>
            {" "}
            in <Bidi>{spaceName}</Bidi>
          </>
        ) : (
          ""
        )}
        .
      </p>
    </Dialog>
  );
}

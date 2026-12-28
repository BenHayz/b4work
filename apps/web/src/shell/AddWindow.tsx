import type { DesktopCaptureDraft } from "@b4work/contracts/desktop";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { ApiError, api, isNoAnswerError } from "../lib/api.ts";
import { useTodayDateKey } from "../lib/date.ts";
import { useDesktopCommands } from "../lib/desktop.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { useModal } from "../ui/useModal.ts";
import { SearchWindow, WHOLE_WINDOW } from "./search/SearchWindow.tsx";
import type { AppCommands } from "./search/useActionEntries.tsx";

const nothing = () => {};
/** The search has these, and this window is only for adding. */
const NO_COMMANDS: AppCommands = {
  newSpace: nothing,
  openFocusWindow: nothing,
  undo: nothing,
  redo: nothing,
  sidebar: nothing,
  help: nothing,
};

/**
 * The small window of the desktop app for a new item. The app only hides it, so that it's there at
 * once the next time, and a text that someone hasn't finished is still in it.
 */
export function AddWindow() {
  const queryClient = useQueryClient();
  const todayKey = useTodayDateKey();
  const [round, setRound] = useState(0);
  const [draft, setDraft] = useState<DesktopCaptureDraft | null>(null);
  const bootstrap = useQuery({
    queryKey: queryKeys.bootstrap(todayKey),
    queryFn: () => api.getBootstrap(todayKey),
    placeholderData: (before) => before,
  });

  // Nobody tells this window about changes, so it looks for them whenever it opens
  useDesktopCommands((command) => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix });
    if (typeof command === "object" && "add" in command) {
      setDraft(command.add);
      setRound((prev) => prev + 1);
    }
  });

  function close(): void {
    void window.b4workDesktop?.closeAddWindow();
    setDraft(null);
    setRound((prev) => prev + 1);
  }

  const { data } = bootstrap;
  if (data && !data.isFirstRun) {
    return (
      <SearchWindow
        key={round}
        mode="add"
        text={draft?.text}
        initialUrl={draft?.url}
        initialNotes={draft?.notes}
        isWholeWindow
        bootstrap={data}
        commands={NO_COMMANDS}
        onOpenItem={(itemId) => void window.b4workDesktop?.openItem(itemId)}
        onClose={close}
      />
    );
  }
  if (bootstrap.isPending) return null;
  return (
    <Notice key={round} onClose={close}>
      {data ? (
        "Open B4Work first, and choose what you want to use it for."
      ) : (
        <>
          {bootstrap.error &&
          !isNoAnswerError(bootstrap.error) &&
          bootstrap.error instanceof ApiError
            ? bootstrap.error.message
            : "B4Work doesn't answer right now."}
          <button
            type="button"
            onClick={async () => {
              if (!bootstrap.error || isNoAnswerError(bootstrap.error)) {
                await window.b4workDesktop?.start();
              }
              await bootstrap.refetch();
            }}
            className={SECONDARY_BUTTON}
          >
            Try again
          </button>
        </>
      )}
    </Notice>
  );
}

function Notice(props: { children: ReactNode; onClose: () => void }) {
  const { ref, onClose } = useModal(props.onClose);
  return (
    <dialog ref={ref} aria-label="Add an item" onClose={onClose} className={WHOLE_WINDOW}>
      <div className="m-auto flex flex-col items-center gap-3 p-6 text-center text-sm">
        {props.children}
      </div>
    </dialog>
  );
}

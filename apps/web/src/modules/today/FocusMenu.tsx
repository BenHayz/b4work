import type { BootstrapPayload, FocusSession } from "@b4work/contracts";
import { Plus, Timer } from "lucide-react";
import { useState } from "react";
import { useFocusTimer } from "../../lib/useFocusTimer.ts";
import { AddFocusDialog, StartFocusDialog } from "../../ui/FocusDialogs.tsx";
import { Menu } from "../../ui/Menu.tsx";

/** Starts the focus timer, or adds time that nobody started it for. */
export function FocusMenu(props: {
  bootstrap: BootstrapPayload;
  /** The day that added time is meant to count for. */
  dateKey: string;
  running: FocusSession | null;
  onOpenTimer: () => void;
}) {
  const timer = useFocusTimer();
  const [dialog, setDialog] = useState<"start" | "add" | null>(null);
  const close = () => setDialog(null);
  return (
    <>
      <Menu
        label="Focus"
        icon={Timer}
        groups={[
          {
            entries: props.running
              ? [{ label: "Open the timer", icon: Timer, onSelect: props.onOpenTimer }]
              : [
                  ...[25, 50].map((plannedMinutes) => ({
                    label: `For ${plannedMinutes} minutes`,
                    icon: Timer,
                    disabled: timer.isBusy,
                    onSelect: () => void timer.start({ plannedMinutes }),
                  })),
                  { label: "Another length…", icon: Timer, onSelect: () => setDialog("start") },
                ],
          },
          {
            entries: [{ label: "Add time by hand…", icon: Plus, onSelect: () => setDialog("add") }],
          },
        ]}
      />
      {dialog === "start" && <StartFocusDialog onClose={close} />}
      {dialog === "add" && (
        <AddFocusDialog spaces={props.bootstrap.spaces} dateKey={props.dateKey} onClose={close} />
      )}
    </>
  );
}

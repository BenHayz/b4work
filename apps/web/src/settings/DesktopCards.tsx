import {
  type DesktopApp,
  type DesktopSettingsChange,
  USUAL_ADD_KEYS,
} from "@b4work/contracts/desktop";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { queryKeys } from "../lib/queryKeys.ts";
import { Key } from "../ui/Key.tsx";
import { Switch } from "../ui/Switch.tsx";
import { SettingsCard } from "./SettingsCard.tsx";

const SYMBOLS: Record<string, string> = { Control: "⌃", Option: "⌥", Shift: "⇧", Command: "⌘" };

/** "Control+Command+B" the way a Mac writes it: "⌃⌘B". */
const inSymbols = (keys: string) =>
  keys
    .split("+")
    .map((key) => SYMBOLS[key] ?? key)
    .join("");

/** What the desktop app does while someone uses another app. */
export function DesktopCards({ app }: { app: DesktopApp }) {
  const queryClient = useQueryClient();
  const queryKey = queryKeys.desktopSettings();
  const { data } = useQuery({ queryKey, queryFn: () => app.readSettings() });
  const change = useMutation({
    // Everything that the app gets is copied, so it shouldn't get more than this
    mutationFn: (wanted: DesktopSettingsChange) => app.changeSettings(wanted),
    onSuccess: (settings) => queryClient.setQueryData(queryKey, settings),
  });
  if (!data) return null;
  const { addKeys, areAddKeysTaken, atLogin } = data;
  return (
    <>
      <SettingsCard
        title="Add from any app"
        description={
          <>
            Press <Key>{inSymbols(addKeys ?? USUAL_ADD_KEYS)}</Key> anywhere, write what there is to
            do, and go on with what you were doing.
          </>
        }
        action={
          <Switch
            checked={addKeys !== null}
            label="Add from any app"
            onChange={(on) => change.mutate({ addKeys: on ? USUAL_ADD_KEYS : null })}
          />
        }
      >
        {areAddKeysTaken && (
          <Problem>Another app uses these keys already, so B4Work doesn't get them.</Problem>
        )}
      </SettingsCard>
      <SettingsCard
        title="Open at login"
        description="Only in the menu bar, without a window. Then B4Work can always tell you when something needs you."
        action={
          <Switch
            checked={atLogin === "on"}
            label="Open at login"
            onChange={(on) => change.mutate({ opensAtLogin: on })}
          />
        }
      >
        {atLogin === "blocked" && (
          <Problem>
            Your computer doesn't allow it. You can change that in its settings, under Login Items.
          </Problem>
        )}
      </SettingsCard>
    </>
  );
}

function Problem({ children }: { children: string }) {
  return <p className="text-xs leading-relaxed text-amber-200">{children}</p>;
}

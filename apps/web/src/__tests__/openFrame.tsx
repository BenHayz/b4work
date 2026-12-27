import { useQuery } from "@tanstack/react-query";
import { screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { vi } from "vitest";
import { api } from "../lib/api.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { AppShell } from "../shell/AppShell.tsx";
import { TODAY } from "./fixtures.tsx";
import { showAt } from "./showAt.tsx";

type FrameProps = Omit<ComponentProps<typeof AppShell>, "bootstrap" | "children">;

/** An empty page in the app frame, with what the server has right now. */
function Frame(props: FrameProps) {
  const { data } = useQuery({
    queryKey: queryKeys.bootstrap(TODAY),
    queryFn: () => api.getBootstrap(TODAY),
  });
  return (
    data && (
      <AppShell {...props} bootstrap={data}>
        <p>The page</p>
      </AppShell>
    )
  );
}

/** Opens a page with everything around it: the sidebar, the search and the shortcuts. */
export async function openFrame(address: string, options: Partial<FrameProps> = {}) {
  const onOpenItem = vi.fn();
  const shown = showAt(
    address,
    <Frame
      syncStatus="connected"
      onRetryBootstrap={() => {}}
      onOpenItem={onOpenItem}
      onCloseItem={() => {}}
      focusWindowOpen={false}
      onOpenFocusWindow={() => {}}
      onCloseFocusWindow={() => {}}
      {...options}
    />,
  );
  await screen.findByText("The page");
  const where = () => `${shown.history.location.pathname}${shown.history.location.search}`;
  return { ...shown, onOpenItem, where };
}

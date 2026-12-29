import type { BootstrapPayload, Space } from "@b4work/contracts";
import { PAGE_TEMPLATES } from "@b4work/contracts/pageTemplates";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  ArrowUpCircle,
  BookOpen,
  Bot,
  CopyPlus,
  DatabaseBackup,
  FilePlus2,
  FolderPlus,
  GitBranch,
  Keyboard,
  type LucideIcon,
  Monitor,
  Moon,
  Palette,
  PanelLeft,
  Pause,
  Play,
  Plus,
  Redo2,
  RefreshCw,
  ScrollText,
  Sun,
  Timer,
  TimerOff,
  Undo2,
} from "lucide-react";
import { api } from "../../lib/api.ts";
import { useTodayDateKey } from "../../lib/date.ts";
import { readItemTemplates } from "../../lib/itemTemplates.ts";
import { isModuleOn } from "../../lib/modules.ts";
import { keepPage, UNTITLED } from "../../lib/pages.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { keyLabels, SHORTCUTS } from "../../lib/shortcuts.ts";
import { activeSpaces } from "../../lib/spaces.ts";
import {
  setPalette,
  setTheme,
  THEME_PALETTES,
  type ThemePreference,
  useThemePalette,
  useThemePreference,
} from "../../lib/theme.ts";
import { useAppUpdate } from "../../lib/useAppUpdate.ts";
import { useBackupNow } from "../../lib/useBackupNow.ts";
import { useFocusTimer } from "../../lib/useFocusTimer.ts";
import { isWide } from "../../lib/useIsWide.ts";
import { useOpenPage } from "../../lib/useOpenPage.ts";
import { useRunItemTemplate } from "../../lib/useRunItemTemplate.ts";
import { useRunRoutine } from "../../lib/useRunRoutine.ts";
import { usePageTemplates } from "../../modules/pages/PageTemplates.tsx";
import type { Entry } from "./entries.ts";

/** What the app frame can do, on every page. */
export interface AppCommands {
  newSpace: () => void;
  openFocusWindow: () => void;
  undo: () => void;
  redo: () => void;
  sidebar: () => void;
  help: () => void;
}

const THEMES: Record<ThemePreference, { name: string; icon: LucideIcon }> = {
  system: { name: "Use the theme of the computer", icon: Monitor },
  dark: { name: "Use the dark theme", icon: Moon },
  light: { name: "Use the light theme", icon: Sun },
};

/** Everything to do that isn't going somewhere. The last ones only come up when someone types. */
export function useActionEntries(props: {
  bootstrap: BootstrapPayload;
  commands: AppCommands;
  /** The Space whose page is open. A new page belongs there. */
  space?: Space;
  onAddItem: () => void;
  onOpenItem: (itemId: string) => void;
  /** Closes the search window, because messages and other windows would be behind it. */
  close: () => void;
}): { main: Entry[]; others: Entry[] } {
  const { bootstrap, commands, space, close } = props;
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const todayKey = useTodayDateKey();
  const theme = useThemePreference();
  const palette = useThemePalette();
  const timer = useFocusTimer();
  const backUp = useBackupNow();
  const appUpdate = useAppUpdate();
  const runRoutine = useRunRoutine();
  const runItemTemplate = useRunItemTemplate(props.onOpenItem);
  const pageTemplates = usePageTemplates();
  const routines = useQuery({ queryKey: queryKeys.routines(), queryFn: () => api.listRoutines() });
  const entry = bootstrap.spaces.find((each) => each.space.id === space?.id);
  const isForSpace = Boolean(entry && isModuleOn(entry, "pages"));
  const { openPage } = useOpenPage({ bootstrap, spaceId: null, tabSpaceId: space?.id });
  const startPage = useMutation({
    mutationFn: (page: { title: string; contentMd: string } | "log") =>
      page === "log"
        ? api.upsertDailyLog({ dateKey: todayKey, spaceId: null })
        : api.createPage({ ...page, spaceId: (isForSpace && space?.id) || null }),
    onSuccess: ({ page }) => {
      keepPage(queryClient, page);
      void queryClient.invalidateQueries({ queryKey: queryKeys.pagesListPrefix });
      openPage(page);
    },
  });

  const action = (
    id: string,
    name: string,
    Icon: LucideIcon,
    run: () => void,
    more: Partial<Entry> = {},
  ): Entry => ({
    id: `action:${id}`,
    kind: "action",
    name,
    icon: <Icon className="h-4 w-4 shrink-0" />,
    run: () => {
      close();
      run();
    },
    ...more,
  });

  const isTodayOn = isModuleOn(bootstrap, "today");
  const arePagesOn = isModuleOn(bootstrap, "pages");
  const session = isTodayOn ? bootstrap.activeFocusSession : null;
  const { pendingProposals } = bootstrap.counts;
  const github = routines.data?.routines.find(({ kind }) => kind === "github_sync");
  const focus = (minutes: number) =>
    action(
      `focus:${minutes}`,
      `Focus for ${minutes} minutes`,
      Timer,
      () => void timer.start({ plannedMinutes: minutes }),
      { words: "timer start session pomodoro deep work" },
    );
  const newPage = (id: string, name: string, page: { title: string; contentMd: string }) =>
    action(`page:${id}`, name, FilePlus2, () => startPage.mutate(page), {
      detail: isForSpace ? space?.name : undefined,
      words: "create add document note write template",
    });

  const main = [
    {
      ...action("add", SHORTCUTS.add.does, Plus, () => {}, {
        keys: keyLabels("add"),
        words: "new create task capture",
      }),
      run: props.onAddItem,
    },
    (arePagesOn || isForSpace) && newPage("blank", "New page", { title: UNTITLED, contentMd: "" }),
    arePagesOn &&
      action("log", "Open today's log", BookOpen, () => startPage.mutate("log"), {
        words: "daily notes diary journal page",
      }),
    session
      ? action("timer", "Open the focus timer", Timer, commands.openFocusWindow)
      : isTodayOn && focus(25),
    isModuleOn(bootstrap, "agents") &&
      pendingProposals > 0 &&
      action(
        "approvals",
        `Review approvals (${pendingProposals})`,
        Bot,
        () => void navigate({ to: "/agents" }),
        { words: "approve agents requests" },
      ),
    action("space", "New Space", FolderPlus, commands.newSpace, {
      words: "create add project area",
    }),
    action("undo", SHORTCUTS.undo.does, Undo2, commands.undo, {
      keys: keyLabels("undo"),
      words: "revert back",
    }),
    // Phones have no such keys
    isWide() &&
      action("help", "Keyboard shortcuts", Keyboard, commands.help, {
        keys: keyLabels("help"),
        words: "keys help",
      }),
  ];

  const others = [
    session
      ? action(
          session.status === "paused" ? "focus:resume" : "focus:pause",
          session.status === "paused" ? "Resume the focus timer" : "Pause the focus timer",
          session.status === "paused" ? Play : Pause,
          () => void (session.status === "paused" ? timer.resume(session) : timer.pause(session)),
          { words: "timer break pause resume continue" },
        )
      : isTodayOn && focus(50),
    !session &&
      isTodayOn &&
      action(
        "focus:open",
        "Focus until I stop",
        Timer,
        () => void timer.start({ plannedMinutes: null }),
        { words: "timer start session stopwatch count up open ended" },
      ),
    session &&
      action(
        "stop",
        "Stop the focus timer and save the time",
        TimerOff,
        () => void timer.finish(session),
        { words: "finish complete end" },
      ),
    action("redo", "Redo the last change", Redo2, commands.redo, { keys: keyLabels("redo") }),
    ...(arePagesOn || isForSpace
      ? [
          ...pageTemplates.map(({ id, name, contentMd }) =>
            newPage(id, `New page: ${name}`, { title: name, contentMd }),
          ),
          ...PAGE_TEMPLATES.map(({ id, name, title, contentMd }) =>
            newPage(id, `New page: ${name}`, { title: title(todayKey), contentMd }),
          ),
        ]
      : []),
    ...activeSpaces(bootstrap.spaces).flatMap(
      ({ space: { id: spaceId, name: spaceName, settings } }) =>
        readItemTemplates({ settings }).map(({ id, name, title }) =>
          action(
            `item:${spaceId}:${id}`,
            `New item: ${name}`,
            CopyPlus,
            () => runItemTemplate.mutate({ spaceId, templateId: id }),
            { detail: spaceName, words: `create add template ${title}` },
          ),
        ),
    ),
    // On a phone, the sidebar only opens for a moment
    isWide() &&
      action("sidebar", SHORTCUTS.sidebar.does, PanelLeft, commands.sidebar, {
        keys: keyLabels("sidebar"),
        words: "collapse expand navigation",
      }),
    action("backup", "Back up now", DatabaseBackup, () => backUp.mutate(), {
      words: "backup save copy",
    }),
    appUpdate.update?.state === "update_available" &&
      appUpdate.update.latestVersion &&
      appUpdate.update.install.supported &&
      !appUpdate.isInstalling &&
      action(
        "install-update",
        `Update B4Work to v${appUpdate.update.latestVersion}`,
        ArrowUpCircle,
        () => {
          appUpdate.installUpdate.mutate();
          void navigate({ to: "/settings/$section", params: { section: "about" } });
        },
        { words: "upgrade install release version latest" },
      ),
    action(
      "check-updates",
      "Check for updates",
      RefreshCw,
      () => {
        appUpdate.checkForUpdates.mutate();
        void navigate({ to: "/settings/$section", params: { section: "about" } });
      },
      { words: "update upgrade version release latest" },
    ),
    action(
      "changelog",
      "What's new (Changelog)",
      ScrollText,
      () => void navigate({ to: "/settings/$section", params: { section: "about" } }),
      { words: "changelog release notes history version updates" },
    ),
    // Others find it in the settings
    github &&
      (github.enabled || github.lastRunAt) &&
      action("github", "Sync with GitHub now", GitBranch, () => runRoutine.mutate(github), {
        words: "pull requests issues refresh",
      }),
    ...(["dark", "light", "system"] as const)
      .filter((each) => each !== theme)
      .map((each) =>
        action(`theme:${each}`, THEMES[each].name, THEMES[each].icon, () => setTheme(each), {
          words: "mode appearance colors",
        }),
      ),
    ...THEME_PALETTES.filter((each) => each.id !== palette).map((each) =>
      action(
        `palette:${each.id}`,
        `Use the ${each.name} color theme`,
        Palette,
        () => setPalette(each.id),
        {
          words: `theme palette colors appearance ${each.id}`,
        },
      ),
    ),
  ];

  return { main: main.filter((each) => !!each), others: others.filter((each) => !!each) };
}

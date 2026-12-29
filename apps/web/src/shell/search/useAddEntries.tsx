import type { BootstrapPayload, CreateItemInput } from "@b4work/contracts";
import { shortAddress } from "@b4work/contracts/itemLinks";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { useRef } from "react";
import { api } from "../../lib/api.ts";
import { createClientBatchId } from "../../lib/batchId.ts";
import { dayInWords, useTodayDateKey } from "../../lib/date.ts";
import { isModuleOn } from "../../lib/modules.ts";
import { buildCapturedLinks, capturedFields, useQuickCapture } from "../../lib/quickCapture.ts";
import { activeSpaces } from "../../lib/spaces.ts";
import { invalidateWorkspaceItemQueries } from "../../lib/useItemMutations.ts";
import { useOfferUndo } from "../../lib/useUndoableChange.ts";
import { CaptureDetails } from "../../ui/CaptureDetails.tsx";
import type { Entry } from "./entries.ts";
import type { Here } from "./useHere.ts";

/** Where a new item goes. Without a Space and a day, that is Intake. */
type Target = Pick<Here, "space" | "project" | "dateKey">;

export interface AddedItemNotice {
  itemId: string;
  title: string;
  place: string;
  batchId: string;
  submittedText: string;
}

/**
 * Adds what someone typed: to what the page behind the window shows, unless the text itself says a
 * Space or a day. Otherwise it goes to Intake, where it waits for a decision.
 */
export function useAddEntries(props: {
  bootstrap: BootstrapPayload;
  here: Here;
  rawText: string;
  typed: string;
  attachedUrl?: string;
  notes?: string;
  stayOpen?: boolean;
  onAdded: (added: AddedItemNotice, options: { close: boolean }) => void;
  onOpenItem: (itemId: string) => void;
}) {
  const { bootstrap, here, rawText, typed, attachedUrl, notes, stayOpen = false } = props;
  const queryClient = useQueryClient();
  const offerUndo = useOfferUndo();
  const todayKey = useTodayDateKey();
  const readCapture = useQuickCapture(bootstrap);
  const isBusy = useRef(false);
  const add = useMutation({
    mutationFn: (vars: {
      item: CreateItemInput;
      place: string;
      batchId: string;
      close: boolean;
      submittedText: string;
    }) => api.createItem(vars.item, { batchId: vars.batchId }),
    // A message would be behind the window
    meta: { showsOwnError: true },
    onSuccess: ({ item }, { place, batchId, close, submittedText }) => {
      isBusy.current = false;
      invalidateWorkspaceItemQueries(queryClient);
      props.onAdded(
        { itemId: item.id, title: item.title, place, batchId, submittedText },
        { close },
      );
      if (close) {
        offerUndo(`Added "${item.title}" ${place}`, batchId, {
          next: { label: "Open", run: () => props.onOpenItem(item.id) },
        });
      }
    },
    onError: () => {
      isBusy.current = false;
    },
  });

  const hereTarget: Target = {
    space: here.space && !here.space.archivedAt ? here.space : undefined,
    project:
      here.project && !here.project.archivedAt && here.space && !here.space.archivedAt
        ? here.project
        : undefined,
    dateKey: here.dateKey,
  };
  const usual: Target[] = [
    ...(hereTarget.space || hereTarget.dateKey ? [hereTarget] : []),
    ...(isModuleOn(bootstrap, "intake") ? [{}] : []),
    ...(isModuleOn(bootstrap, "today") && here.dateKey !== todayKey ? [{ dateKey: todayKey }] : []),
  ];
  // Without Intake and Today, only Spaces show new items
  const targets: Target[] =
    usual.length > 0 ? usual : activeSpaces(bootstrap.spaces).map(({ space }) => ({ space }));

  const describe = ({ space, project, dateKey }: Target): string =>
    [
      space
        ? project
          ? `to ${space.name} / ${project.name}`
          : `to ${space.name}`
        : !dateKey && "to Intake",
      dateKey && `for ${dayInWords(dateKey, todayKey)}`,
    ]
      .filter(Boolean)
      .join(" ");

  function toEntry(
    target: Target,
    options: { wordForWord?: boolean; showWarnings?: boolean } = {},
  ): Entry {
    const parsed = readCapture(typed, target.space?.id, target.dateKey);
    const { scheduledFor = target.dateKey, spaceId } = parsed;
    const inText = bootstrap.spaces.find(({ space }) => space.id === spaceId)?.space;
    const resolvedSpace = options.wordForWord ? target.space : (inText ?? target.space);
    const resolvedProject =
      target.project && resolvedSpace && target.project.spaceId === resolvedSpace.id
        ? target.project
        : undefined;
    const finalTarget: Target = {
      space: resolvedSpace,
      project: resolvedProject,
      dateKey: options.wordForWord ? target.dateKey : scheduledFor,
    };
    const place = describe(finalTarget);
    const fallbackTitle = !typed && attachedUrl ? shortAddress(attachedUrl) : parsed.title;
    const trimmedNotes = notes?.trim();
    const wordForWordLinks = buildCapturedLinks([], attachedUrl);
    const fields = options.wordForWord
      ? {
          title: typed,
          ...(trimmedNotes ? { description: trimmedNotes } : {}),
          ...(wordForWordLinks.length > 0 ? { meta: { links: wordForWordLinks } } : {}),
        }
      : {
          ...capturedFields(
            { ...parsed, title: fallbackTitle },
            { extraUrl: attachedUrl, notes: trimmedNotes },
          ),
        };
    const submit = (close: boolean) => {
      if (isBusy.current) return; // A second Enter while this add is still in flight
      isBusy.current = true;
      add.mutate({
        item: {
          ...fields,
          spaceId: finalTarget.space?.id ?? null,
          ...(finalTarget.project ? { projectId: finalTarget.project.id } : {}),
          scheduledFor: finalTarget.dateKey,
        },
        place,
        batchId: createClientBatchId(),
        close,
        submittedText: rawText,
      });
    };
    return {
      id: `add:${options.wordForWord ? "word for word" : place}`,
      kind: "add",
      name: fields.title,
      detail: options.wordForWord ? `${place}, word for word` : place,
      icon: <Plus className="h-4 w-4 shrink-0" />,
      // The name of the entry says the Space and the day
      details: !options.wordForWord && (
        <CaptureDetails
          parsed={{
            ...parsed,
            spaceName: undefined,
            scheduledFor: undefined,
            warnings: options.showWarnings ? parsed.warnings : [],
          }}
        />
      ),
      run: () => submit(!stayOpen),
      ...(stayOpen ? { alternative: { name: "Add and close", run: () => submit(true) } } : {}),
    };
  }

  const first = targets[0];
  const parsed = readCapture(typed, first?.space?.id, first?.dateKey);
  const effectiveTitle = !typed && attachedUrl ? shortAddress(attachedUrl) : parsed.title;
  const saysWhere = Boolean(parsed.spaceId || parsed.scheduledFor);
  const canCreate = Boolean(typed || attachedUrl);
  const entries =
    canCreate && first
      ? [
          ...(saysWhere ? [first] : targets).map((target, index) =>
            toEntry(target, { showWarnings: index === 0 }),
          ),
          ...(typed && (parsed.hasMetadata || parsed.title !== typed) && typed.length <= 240
            ? [toEntry(first, { wordForWord: true })]
            : []),
        ]
      : [];
  return {
    entries,
    /** What the new item is called, without the details in the text. */
    title: effectiveTitle,
    /** Where it goes when the text doesn't say it. */
    place: first && describe(first),
    error: add.error,
    isAdding: add.isPending,
  };
}

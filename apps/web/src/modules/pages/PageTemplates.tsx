import type { UserPageTemplate } from "@b4work/contracts";
import {
  MAX_USER_PAGE_TEMPLATE_CONTENT_BYTES,
  MAX_USER_PAGE_TEMPLATES,
  PAGE_TEMPLATES,
} from "@b4work/contracts/pageTemplates";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Trash2 } from "lucide-react";
import { useId, useState } from "react";
import { api } from "../../lib/api.ts";
import { createClientBatchId } from "../../lib/batchId.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { useOfferUndo } from "../../lib/useUndoableChange.ts";
import { Bidi } from "../../ui/BidiText.tsx";
import { PRIMARY_BUTTON, QUIET_BUTTON, SECONDARY_BUTTON } from "../../ui/buttonStyles.ts";
import { Dialog } from "../../ui/Dialog.tsx";
import { FIELD } from "../../ui/fieldStyles.ts";
import { LIST_CARD } from "../../ui/listStyles.ts";

const NO_TEMPLATES: UserPageTemplate[] = [];

/** The templates that the user has made. */
export function usePageTemplates(): UserPageTemplate[] {
  const { data } = useQuery({
    queryKey: queryKeys.pageTemplates(),
    queryFn: () => api.listPageTemplates(),
  });
  return data?.templates ?? NO_TEMPLATES;
}

/** Something to start an empty page with. */
export function StartWithTemplate(props: {
  todayKey: string;
  onPick: (template: { title: string; contentMd: string }) => void;
}) {
  const { todayKey, onPick } = props;
  const own = usePageTemplates();
  const [isManaging, setIsManaging] = useState(false);
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-ink-secondary">
      Start with
      {own.map(({ id, name, contentMd }) => (
        <button
          key={id}
          type="button"
          onClick={() => onPick({ title: name, contentMd })}
          className={`${SECONDARY_BUTTON} b4-bidi`}
        >
          {name}
        </button>
      ))}
      {PAGE_TEMPLATES.map(({ id, name, title, contentMd }) => (
        <button
          key={id}
          type="button"
          onClick={() => onPick({ title: title(todayKey), contentMd })}
          className={SECONDARY_BUTTON}
        >
          {name}
        </button>
      ))}
      {own.length > 0 && (
        <button type="button" onClick={() => setIsManaging(true)} className={QUIET_BUTTON}>
          Your templates...
        </button>
      )}
      {isManaging && <TemplateList templates={own} onClose={() => setIsManaging(false)} />}
    </div>
  );
}

/** Removes templates. Messages are hidden behind a dialog, so what is gone can come back in here. */
function TemplateList(props: { templates: UserPageTemplate[]; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [deleted, setDeleted] = useState<{ template: UserPageTemplate; batchId: string }[]>([]);
  const refresh = () => queryClient.invalidateQueries({ queryKey: queryKeys.pageTemplates() });
  const remove = useMutation({
    mutationFn: async (template: UserPageTemplate) => {
      const batchId = createClientBatchId();
      await api.deletePageTemplate(template.id, { batchId });
      await refresh();
      setDeleted((before) => [...before, { template, batchId }]);
    },
    meta: { showsOwnError: true },
  });
  const restore = useMutation({
    mutationFn: async (batchId: string) => {
      await api.undoBatch(batchId);
      await refresh();
      setDeleted((before) => before.filter((each) => each.batchId !== batchId));
    },
    meta: { showsOwnError: true },
  });
  const isBusy = remove.isPending || restore.isPending;
  const error = remove.error ?? restore.error;
  return (
    <Dialog title="Your templates" closeLabel="Done" onClose={props.onClose}>
      <ul className={LIST_CARD}>
        {props.templates.map((template) => (
          <li key={template.id} className="flex items-center justify-between gap-3 px-3 py-2">
            <span className="b4-bidi min-w-0 truncate text-ink-primary">{template.name}</span>
            <button
              type="button"
              aria-label={`Delete the template "${template.name}"`}
              title="Delete"
              disabled={isBusy}
              onClick={() => remove.mutate(template)}
              className={QUIET_BUTTON}
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </li>
        ))}
        {deleted.map(({ template, batchId }) => (
          <li key={batchId} className="flex items-center justify-between gap-3 px-3 py-2">
            <span className="min-w-0 truncate text-ink-muted">
              Deleted “<Bidi>{template.name}</Bidi>”
            </span>
            <button
              type="button"
              disabled={isBusy}
              onClick={() => restore.mutate(batchId)}
              className={QUIET_BUTTON}
            >
              Undo
            </button>
          </li>
        ))}
      </ul>
      {error && (
        <p role="alert" className="text-danger">
          {error.message}
        </p>
      )}
    </Dialog>
  );
}

/** Saves the text of a page, to start other pages with. */
export function SaveTemplateDialog(props: {
  title: string;
  contentMd: string;
  onClose: () => void;
}) {
  const { contentMd, onClose } = props;
  const queryClient = useQueryClient();
  const offerUndo = useOfferUndo();
  const formId = useId();
  const [name, setName] = useState(props.title);
  const isTooLong =
    new TextEncoder().encode(contentMd).byteLength > MAX_USER_PAGE_TEMPLATE_CONTENT_BYTES;
  const isFull = usePageTemplates().length >= MAX_USER_PAGE_TEMPLATES;
  const save = useMutation({
    mutationFn: async () => {
      const batchId = createClientBatchId();
      const { template } = await api.createPageTemplate(
        { name: name.trim(), contentMd },
        { batchId },
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.pageTemplates() });
      onClose();
      offerUndo(`Saved the template “${template.name}”`, batchId);
    },
    meta: { showsOwnError: true },
  });
  return (
    <Dialog
      title="Save as a template"
      busy={save.isPending}
      onClose={onClose}
      actions={
        <button
          type="submit"
          form={formId}
          disabled={save.isPending || isTooLong || isFull || !name.trim()}
          className={PRIMARY_BUTTON}
        >
          Save
        </button>
      }
    >
      <p>New pages can start with the text of this one. Later changes to this page stay here.</p>
      <form
        id={formId}
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <label className="space-y-1 text-xs">
          Name
          <input
            required
            dir="auto"
            maxLength={80}
            value={name}
            onChange={(e) => setName(e.target.value)}
            className={FIELD}
          />
        </label>
      </form>
      {(isTooLong || isFull || save.isError) && (
        <p role="alert" className="text-danger">
          {isTooLong
            ? "This page is too long for a template."
            : isFull
              ? `You have ${MAX_USER_PAGE_TEMPLATES} templates already. Delete one first: an empty page shows them.`
              : save.error?.message}
        </p>
      )}
    </Dialog>
  );
}

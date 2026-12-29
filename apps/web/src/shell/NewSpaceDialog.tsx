import type { SpaceTemplate, SpaceTemplateInfo } from "@b4work/contracts";
import { isProjectSpace } from "@b4work/contracts/projects";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { api } from "../lib/api.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { PRIMARY_BUTTON, QUIET_BUTTON } from "../ui/buttonStyles.ts";
import { ChoiceCard } from "../ui/ChoiceCard.tsx";
import { DateField } from "../ui/DateField.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { FIELD } from "../ui/fieldStyles.ts";

/** Makes a Space. What it is for decides which steps and tabs it starts with. */
export function NewSpaceDialog(props: {
  templates: readonly SpaceTemplateInfo[];
  onCreated: (slug: string) => void;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const formId = useId();
  const targetDateId = useId();
  const [name, setName] = useState("");
  const [template, setTemplate] = useState<SpaceTemplate>("project");
  const [targetDate, setTargetDate] = useState<string | null>(null);
  const showTargetDate = isProjectSpace({ template });
  const create = useMutation({
    mutationFn: () =>
      api.createSpace({
        name: name.trim(),
        template,
        ...(showTargetDate && targetDate ? { targetDate } : {}),
      }),
    meta: { showsOwnError: true },
    onSuccess: async ({ space }) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix });
      await queryClient.invalidateQueries({ queryKey: queryKeys.projectsPrefix });
      props.onCreated(space.slug);
    },
  });
  return (
    <Dialog
      title="New Space"
      wide
      busy={create.isPending}
      onClose={props.onClose}
      actions={
        <button
          type="submit"
          form={formId}
          disabled={create.isPending || !name.trim()}
          className={PRIMARY_BUTTON}
        >
          Create
        </button>
      }
    >
      <p>A Space keeps what belongs together in one place, such as a project or your home.</p>
      <form
        id={formId}
        onSubmit={(event) => {
          event.preventDefault();
          create.mutate();
        }}
        className="space-y-4"
      >
        <label className="block space-y-1 text-xs">
          Name
          <input
            required
            dir="auto"
            maxLength={80}
            value={name}
            onChange={(event) => setName(event.target.value)}
            className={FIELD}
          />
        </label>
        <fieldset className="space-y-1">
          <legend className="text-xs">What is it for? You can change everything later.</legend>
          <div className="grid gap-2.5 sm:grid-cols-2">
            {props.templates.map(({ id, name, description }) => (
              <ChoiceCard
                key={id}
                name={formId}
                title={name}
                description={description}
                checked={template === id}
                onSelect={() => {
                  setTemplate(id);
                  if (!isProjectSpace({ template: id })) setTargetDate(null);
                }}
              />
            ))}
          </div>
        </fieldset>
        {showTargetDate && (
          <div className="space-y-1 text-xs">
            <label htmlFor={targetDateId} className="block">
              Done by (optional)
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <div className="w-48 max-w-full">
                <DateField
                  id={targetDateId}
                  value={targetDate ?? ""}
                  onCommit={(dateKey) => setTargetDate(dateKey)}
                  className={FIELD}
                />
              </div>
              {targetDate && (
                <button type="button" onClick={() => setTargetDate(null)} className={QUIET_BUTTON}>
                  Clear
                </button>
              )}
            </div>
          </div>
        )}
      </form>
      {create.error && (
        <p role="alert" className="text-danger">
          {create.error.message}
        </p>
      )}
    </Dialog>
  );
}

import type { SpaceTemplate, SpaceTemplateInfo } from "@b4work/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { api } from "../lib/api.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { PRIMARY_BUTTON } from "../ui/buttonStyles.ts";
import { ChoiceCard } from "../ui/ChoiceCard.tsx";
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
  const [name, setName] = useState("");
  const [template, setTemplate] = useState<SpaceTemplate>("project");
  const create = useMutation({
    mutationFn: () =>
      api.createSpace({
        name: name.trim(),
        template,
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
      <p>
        A Space keeps what belongs together in one place, such as work or your home. It starts with
        a General list that you can rename or turn into a project anytime.
      </p>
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
                onSelect={() => setTemplate(id)}
              />
            ))}
          </div>
        </fieldset>
      </form>
      {create.error && (
        <p role="alert" className="text-danger">
          {create.error.message}
        </p>
      )}
    </Dialog>
  );
}

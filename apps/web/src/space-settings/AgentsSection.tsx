import {
  MAX_SPACE_AGENT_INSTRUCTIONS_LEN,
  readSpaceAgentInstructions,
} from "@b4work/contracts/promptBuilder";
import { useId, useState } from "react";
import { useSaveSpace } from "../lib/useSaveSpace.ts";
import { SettingsCard } from "../settings/SettingsCard.tsx";
import { SavedInput } from "../ui/SavedInput.tsx";
import type { SectionProps } from "./sections.ts";

/** What agents get to know about a Space. */
export function AgentsSection({ entry: { space } }: SectionProps) {
  const { save } = useSaveSpace(space, { showsOwnError: true });
  const problemId = useId();
  const [problem, setProblem] = useState<string | null>(null);
  return (
    <SettingsCard
      title="Instructions for agents"
      description="How work is done in this Space, how to test it, and what to leave alone. Every agent that works here gets this text, and it is part of the prompts you copy. Agents can't change it."
    >
      <SavedInput
        framed
        multiline
        aria-label="Instructions for agents"
        aria-describedby={problem ? problemId : undefined}
        aria-invalid={problem !== null}
        limit={MAX_SPACE_AGENT_INSTRUCTIONS_LEN}
        limitLabel="Instructions for agents"
        placeholder="For example: Run the tests before you finish. Keep pull requests small. Ask before you change anything on the live site."
        value={readSpaceAgentInstructions(space.settings) ?? ""}
        onProblem={setProblem}
        onSave={(text) =>
          save(
            { settings: { agentInstructions: text || null } },
            text
              ? `Saved the instructions for agents in “${space.name}”`
              : `Removed the instructions for agents in “${space.name}”`,
          )
        }
        className="min-h-40 leading-relaxed"
      />
      {problem && (
        <p id={problemId} role="alert" className="text-xs text-danger">
          {problem}
        </p>
      )}
    </SettingsCard>
  );
}

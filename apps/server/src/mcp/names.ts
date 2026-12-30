import {
  type BootstrapActiveCycle,
  type BootstrapSpaceList,
  cleanLine,
  type FieldDefinition,
  type Label,
  type ModuleId,
  type SpaceWithMeta,
  type Status,
  type StatusGroup,
} from "@b4work/contracts";
import {
  STATUS_KINDS,
  subtaskStatusChoices,
  subtaskStatusGroup,
  usesSpaceStatusesForSubtasks,
} from "@b4work/contracts/statuses";
import { type AgentApi, orIfOff } from "./api.ts";
import { isId } from "./ids.ts";

/** "In Progress" and "in_progress" are the same name. */
function toKey(name: string): string {
  return cleanLine(name)
    .toLowerCase()
    .replace(/[\s_-]+/g, " ");
}

export function isNamed(name: string, given: string): boolean {
  return toKey(name) === toKey(given);
}

/** Matches a generic status kind by group ("todo", "in_progress") or plain name ("To do", "In progress"). */
function statusGroupOf(given: string): StatusGroup | undefined {
  return STATUS_KINDS.find((kind) => isNamed(kind.group, given) || isNamed(kind.name, given))
    ?.group;
}

const OR = new Intl.ListFormat("en", { type: "disjunction" });
const MAX_CHOICES = 60;

/** Says what there is instead, so that an agent can go on without asking. */
export function notFound(what: string, given: string, names: Iterable<string>, where = ""): Error {
  const all = [...new Set(names)];
  const choices =
    all.length > MAX_CHOICES
      ? [...all.slice(0, MAX_CHOICES), `one of ${all.length - MAX_CHOICES} more`]
      : all;
  const advice = choices.length > 0 ? `Use ${OR.format(choices)}.` : "There are none yet.";
  return new Error(`There is no ${what} called "${given}"${where}. ${advice}`);
}

export function isOn(space: SpaceWithMeta, moduleId: ModuleId): boolean {
  return space.modules.some((mod) => mod.manifest.id === moduleId && mod.effectiveEnabled);
}

/** The custom fields that people see in this Space. */
export function fieldsOf(space: SpaceWithMeta | undefined): readonly FieldDefinition[] {
  return space && isOn(space, "custom_fields") ? space.fieldDefinitions : [];
}

/** Looks for a custom field by name across all fields first, and only then by key. */
export function findField(
  fields: readonly FieldDefinition[],
  given: string,
): FieldDefinition | undefined {
  return (
    fields.find(({ label }) => isNamed(label, given)) ?? fields.find(({ key }) => key === given)
  );
}

/**
 * What Spaces, statuses, labels and cycles are called. B4Work goes by IDs, but agents read and
 * write names, as people do.
 */
export class Names {
  readonly spaces: readonly SpaceWithMeta[];
  readonly labels: readonly Label[];
  readonly cycles: readonly BootstrapActiveCycle[];
  readonly partial: boolean;
  readonly inboxListId: string | null;
  readonly defaultSpaceId: string | null;
  readonly #api?: AgentApi;

  constructor(
    spaces: readonly SpaceWithMeta[],
    labels: readonly Label[],
    cycles: readonly BootstrapActiveCycle[],
    api?: AgentApi,
    partial = false,
    inboxListId: string | null = null,
    defaultSpaceId: string | null = null,
  ) {
    this.spaces = spaces;
    this.labels = labels;
    this.cycles = cycles;
    this.#api = api;
    this.partial = partial;
    this.inboxListId = inboxListId;
    this.defaultSpaceId = defaultSpaceId;
  }

  static async load(api: AgentApi): Promise<Names> {
    const [{ spaces, partial, inboxListId, defaultSpaceId }, { labels }, { cycles }] =
      await Promise.all([
        api.get<{
          spaces: SpaceWithMeta[];
          partial?: boolean;
          inboxListId?: string | null;
          defaultSpaceId?: string | null;
        }>("/api/spaces"),
        api.get<{ labels: Label[] }>("/api/labels"),
        api
          .get<{ cycles: BootstrapActiveCycle[] }>("/api/cycles", {
            includeCompleted: true,
            includeArchivedSpaces: true,
          })
          .catch(orIfOff({ cycles: [] }, "cycles")),
      ]);
    return new Names(
      spaces,
      labels,
      cycles,
      api,
      Boolean(partial),
      inboxListId ?? null,
      defaultSpaceId ?? null,
    );
  }

  space(id: string | null): SpaceWithMeta | undefined {
    return this.spaces.find(({ space }) => space.id === id);
  }

  /** The name that finds this Space again, even when another one has the same. */
  spaceName(id: string | null): string | undefined {
    const space = this.space(id)?.space;
    return space && this.#spacesNamed(space.name).length > 1 ? space.slug : space?.name;
  }

  status(id: string | null): Status | undefined {
    return this.spaces.flatMap(({ statuses }) => statuses).find((status) => status.id === id);
  }

  labelNames(ids: readonly string[]): string[] {
    return this.labels.filter((label) => ids.includes(label.id)).map((label) => label.name);
  }

  cycleName(id: string | null): string | undefined {
    return this.cycles.find((cycle) => cycle.id === id)?.name;
  }

  listsFor(space: SpaceWithMeta | undefined): BootstrapSpaceList[] {
    if (space) return [...(space.lists ?? [])];
    return this.spaces.flatMap((entry) => entry.lists ?? []);
  }

  list(id: string | null): BootstrapSpaceList | undefined {
    if (!id) return undefined;
    for (const entry of this.spaces) {
      const found = entry.lists?.find((list) => list.id === id);
      if (found) return found;
    }
    return undefined;
  }

  listName(id: string | null): string | undefined {
    return this.list(id)?.name;
  }

  /** Finds a list by ID, slug, or name in `space` (or across accessible Spaces if clear). */
  findList(space: SpaceWithMeta | undefined, given: string): BootstrapSpaceList {
    const lists = this.listsFor(space);
    const byId = lists.filter((list) => isId(list.id, given));
    if (byId.length === 1 && byId[0]) return byId[0];
    if (byId.length > 1) {
      throw new Error(`Several lists match "${given}". Use more characters of the ID.`);
    }
    const matched = lists.filter((list) => list.slug === given || isNamed(list.name, given));
    if (new Set(matched.map((list) => list.spaceId)).size > 1) {
      throw new Error(`Several Spaces have a list called "${given}". Say which Space you mean.`);
    }
    const found = matched.find((list) => list.archivedAt === null) ?? matched[0];
    if (found) return found;
    throw notFound(
      "list",
      given,
      lists.filter((list) => list.archivedAt === null).map((list) => list.name),
      space ? ` in ${space.space.name}` : "",
    );
  }

  async findSpace(given: string): Promise<SpaceWithMeta> {
    const named = this.#spacesNamed(given);
    const [only] = named;
    if (only && named.length === 1) return only;
    const found = this.spaces.find(({ space }) => space.slug === given || isId(space.id, given));
    if (found) return found;
    if (named.length > 1) {
      const slugs = OR.format(named.map(({ space }) => space.slug));
      throw new Error(`Several Spaces are called "${given}". Use ${slugs}.`);
    }
    if (this.#api) {
      await this.#api.get<{ spaces: SpaceWithMeta[] }>("/api/spaces", { name: given });
    }
    throw notFound(
      "Space",
      given,
      this.spaces.map(({ space }) => this.spaceName(space.id) ?? space.slug),
      this.partial ? " that agents can use" : "",
    );
  }

  /** Whether `given` names a generic status kind ("todo", "To do", "done", …) rather than a custom stage. */
  isStatusKind(given: string): boolean {
    return statusGroupOf(given) !== undefined;
  }

  /** A group such as "done" or plain kind such as "To do" stands for the first status in it. */
  findStatus(space: SpaceWithMeta | undefined, given: string, forSubtask = false): Status {
    if (!space) throw new Error("Items without a Space have no status.");
    const { statuses } = space;
    const kind = statusGroupOf(given);
    if (forSubtask && !usesSpaceStatusesForSubtasks(space.space)) {
      const choices = subtaskStatusChoices(statuses);
      const byKind =
        kind !== undefined
          ? choices.find((choice) => choice.group === subtaskStatusGroup(kind))
          : undefined;
      const byName = statuses.find(({ name }) => isNamed(name, given));
      const matched =
        byKind ??
        (byName
          ? (choices.find((choice) => choice.group === subtaskStatusGroup(byName.group)) ?? byName)
          : undefined);
      if (matched) return matched;
      throw notFound(
        "status",
        given,
        choices.map(({ name }) => name),
        ` in ${space.space.name}`,
      );
    }
    const status =
      statuses.find(({ name }) => isNamed(name, given)) ??
      (kind ? statuses.find(({ group }) => group === kind) : undefined);
    if (status) return status;
    throw notFound(
      "status",
      given,
      statuses.map(({ name }) => name),
      ` in ${space.space.name}`,
    );
  }

  /** A Space's own label comes before one of the same name for all Spaces. */
  findLabel(space: SpaceWithMeta | undefined, given: string): Label {
    const usable = this.labelsFor(space);
    const label = usable.find(({ name }) => isNamed(name, given));
    if (label) return label;
    const where = space ? ` in ${space.space.name}` : " for items without a Space";
    throw notFound(
      "label",
      given,
      usable.map(({ name }) => name),
      where,
    );
  }

  /** The labels that items in this Space can have, its own ones first. */
  labelsFor(space: SpaceWithMeta | undefined): Label[] {
    const own = space ? this.labels.filter(({ spaceId }) => spaceId === space.space.id) : [];
    return [...own, ...this.labels.filter(({ spaceId }) => spaceId === null)];
  }

  /** Without a Space, a cycle of any Space as long as it is clear which one is meant. */
  findCycle(space: SpaceWithMeta | undefined, given: string): BootstrapActiveCycle {
    const cycles = space
      ? this.cycles.filter(({ spaceId }) => spaceId === space.space.id)
      : this.cycles;
    const named = cycles.filter(({ name }) => isNamed(name, given));
    if (new Set(named.map(({ spaceId }) => spaceId)).size > 1) {
      throw new Error(`Several Spaces have a cycle called "${given}". Say which Space you mean.`);
    }
    // An old cycle can have the same name
    const cycle = named.find(({ status }) => status !== "completed") ?? named[0];
    if (cycle) return cycle;
    throw notFound(
      "cycle",
      given,
      cycles.filter(({ status }) => status !== "completed").map(({ name }) => name),
      space ? ` in ${space.space.name}` : "",
    );
  }

  /** Every status with one of these names or groups, for a filter. */
  statusIds(space: SpaceWithMeta | undefined, given: readonly string[]): string[] {
    const statuses = (space ? [space] : this.spaces).flatMap((entry) => entry.statuses);
    const ids = given.flatMap((wanted) => {
      const kind = statusGroupOf(wanted);
      const named = statuses.filter(({ name }) => isNamed(name, wanted));
      const byKind = kind ? statuses.filter(({ group }) => group === kind) : [];
      const found =
        kind !== undefined
          ? [...new Map([...named, ...byKind].map((st) => [st.id, st])).values()]
          : named;
      if (found.length > 0) return found.map(({ id }) => id);
      throw notFound(
        "status",
        wanted,
        statuses.map(({ name }) => name),
        space ? ` in ${space.space.name}` : "",
      );
    });
    return [...new Set(ids)];
  }

  /** Every label with one of these names, for a filter. */
  labelIds(space: SpaceWithMeta | undefined, given: readonly string[]): string[] {
    const labels = space ? this.labelsFor(space) : this.labels;
    return given.flatMap((wanted) => {
      const found = labels.filter(({ name }) => isNamed(name, wanted));
      if (found.length > 0) return found.map(({ id }) => id);
      throw notFound(
        "label",
        wanted,
        labels.map(({ name }) => name),
        space ? ` in ${space.space.name}` : "",
      );
    });
  }

  #spacesNamed(given: string): SpaceWithMeta[] {
    return this.spaces.filter(({ space }) => isNamed(space.name, given));
  }
}

import type { BootstrapPayload, ProjectSummary, SpaceTemplate } from "@b4work/contracts";
import {
  describeItemsDueAfterTarget,
  describeProjectProgress,
  describeTargetDate,
  formatTargetDateLabel,
  isProjectSpace,
} from "@b4work/contracts/projects";
import { countOf } from "@b4work/contracts/words";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ArrowDown, ArrowUp } from "lucide-react";
import { useMemo, useState } from "react";
import { api } from "../lib/api.ts";
import { formatSinceDate, getLocalDateKey } from "../lib/date.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { useStoredState } from "../lib/useStoredState.ts";
import { ProjectStatusBadge } from "../projects/SpaceProjectsPanel.tsx";
import { Bidi } from "../ui/BidiText.tsx";
import { LoadError } from "../ui/LoadError.tsx";
import { SearchField } from "../ui/SearchField.tsx";

type ProjectSortKey = "targetDate" | "lastActivity" | "name";
interface ProjectSort {
  key: ProjectSortKey;
  ascending: boolean;
}

const SORT_LABELS: Record<ProjectSortKey, string> = {
  targetDate: "Target date",
  lastActivity: "Last change",
  name: "Name",
};

const TEMPLATE_LABELS: Record<SpaceTemplate, string> = {
  project: "Project",
  life_area: "Life area",
  habits: "Routines and habits",
  blank: "Blank",
};

function readProjectSort(stored: unknown): ProjectSort {
  const { key, ascending } = (stored ?? {}) as Partial<ProjectSort>;
  if (key && key in SORT_LABELS) {
    return { key: key as ProjectSortKey, ascending: ascending !== false };
  }
  return { key: "targetDate", ascending: true };
}

function displayNameOf(summary: ProjectSummary): string {
  return summary.project ? summary.project.name : summary.space.name;
}

function compareProjects(
  a: ProjectSummary,
  b: ProjectSummary,
  sort: ProjectSort,
  orderBySpaceId: ReadonlyMap<string, number>,
): number {
  const dir = sort.ascending ? 1 : -1;
  if (sort.key === "name") {
    return displayNameOf(a).localeCompare(displayNameOf(b), undefined, { numeric: true }) * dir;
  }
  const tieBreak = () => {
    const aPos = orderBySpaceId.get(a.space.id) ?? Number.MAX_SAFE_INTEGER;
    const bPos = orderBySpaceId.get(b.space.id) ?? Number.MAX_SAFE_INTEGER;
    if (aPos !== bPos) return aPos - bPos;
    return displayNameOf(a).localeCompare(displayNameOf(b), undefined, { numeric: true });
  };
  if (sort.key === "lastActivity") {
    const aHas = a.lastActivityAt !== null ? 0 : 1;
    const bHas = b.lastActivityAt !== null ? 0 : 1;
    if (aHas !== bHas) return aHas - bHas;
    if (a.lastActivityAt && b.lastActivityAt && a.lastActivityAt !== b.lastActivityAt) {
      return a.lastActivityAt.localeCompare(b.lastActivityAt) * dir;
    }
    return tieBreak();
  }
  const aHas = a.targetDate !== null ? 0 : 1;
  const bHas = b.targetDate !== null ? 0 : 1;
  if (aHas !== bHas) return aHas - bHas;
  if (a.targetDate && b.targetDate && a.targetDate !== b.targetDate) {
    return a.targetDate.localeCompare(b.targetDate) * dir;
  }
  return tieBreak();
}

function formatActivity(iso: string | null, todayKey: string): string {
  if (!iso) return "No activity yet";
  const parsed = new Date(iso);
  const dateKey = Number.isNaN(parsed.getTime()) ? iso.slice(0, 10) : getLocalDateKey(parsed);
  if (dateKey === todayKey) return "Today";
  return formatSinceDate(dateKey, todayKey);
}

/** One row per project (or Space) showing progress, recent work, next due, target date, and last change. */
export function ProjectsOverviewPanel(props: {
  bootstrap: BootstrapPayload;
  todayKey: string;
  onOpenItem: (itemId: string) => void;
}) {
  const { bootstrap, todayKey, onOpenItem } = props;
  const [sort, setSort] = useStoredState("b4work-projects-sort", readProjectSort);
  const [searchText, setSearchText] = useState("");
  const [showAllSpaces, setShowAllSpaces] = useState(false);

  const hasOtherSpaces = useMemo(
    () => bootstrap.spaces.some(({ space }) => !isProjectSpace(space)),
    [bootstrap.spaces],
  );

  const projectsQuery = useQuery({
    queryKey: queryKeys.projects(todayKey, showAllSpaces),
    queryFn: () => api.listProjects(todayKey, showAllSpaces),
  });

  const orderBySpaceId = useMemo(
    () => new Map(bootstrap.spaces.map((entry, idx) => [entry.space.id, idx])),
    [bootstrap.spaces],
  );
  const projects = projectsQuery.data?.projects ?? [];
  const needle = searchText.trim().toLowerCase();
  const visible = useMemo(() => {
    const filtered = needle
      ? projects.filter(
          (project) =>
            project.space.name.toLowerCase().includes(needle) ||
            project.space.description.toLowerCase().includes(needle) ||
            (project.project?.name.toLowerCase().includes(needle) ?? false) ||
            (project.project?.description.toLowerCase().includes(needle) ?? false),
        )
      : projects;
    return [...filtered].sort((a, b) => compareProjects(a, b, sort, orderBySpaceId));
  }, [projects, needle, sort, orderBySpaceId]);

  return (
    <section
      aria-label="Projects"
      className="rounded-lg border border-border-subtle bg-surface-elevated"
    >
      <header className="space-y-3 border-b border-border-subtle p-3">
        <div>
          <h2 className="text-sm font-semibold text-ink-primary">Projects</h2>
          <p className="text-xs text-ink-secondary">
            How your projects are doing: open work, recent progress, deadlines, target days, and
            last change.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <SearchField
            label="Filter projects"
            clearLabel="Clear project filter"
            value={searchText}
            onChange={setSearchText}
          />
          <div className="flex items-center gap-1">
            <label className="flex items-center gap-1.5 text-xs text-ink-secondary">
              Sort by
              <select
                aria-label="Sort projects by"
                value={sort.key}
                onChange={(e) => {
                  const key = e.target.value as ProjectSortKey;
                  setSort({ key, ascending: true });
                }}
                className="rounded-md border border-border-subtle bg-surface-card px-2 py-1.5 text-xs text-ink-primary"
              >
                {(Object.entries(SORT_LABELS) as Array<[ProjectSortKey, string]>).map(
                  ([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ),
                )}
              </select>
            </label>
            <button
              type="button"
              aria-label={`Sort direction: ${sort.ascending ? "ascending" : "descending"}`}
              title="Reverse the order"
              onClick={() => setSort({ ...sort, ascending: !sort.ascending })}
              className="rounded p-1.5 text-ink-secondary focus-visible:outline-hidden hover:bg-surface-hover hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent"
            >
              {sort.ascending ? (
                <ArrowUp className="h-3.5 w-3.5" />
              ) : (
                <ArrowDown className="h-3.5 w-3.5" />
              )}
            </button>
          </div>
          {hasOtherSpaces && (
            <label className="inline-flex items-center gap-1.5 text-xs text-ink-secondary">
              <input
                type="checkbox"
                checked={showAllSpaces}
                onChange={(e) => setShowAllSpaces(e.target.checked)}
                className="rounded border-border-subtle accent-accent"
              />
              Show all Spaces
            </label>
          )}
          <span aria-live="polite" className="ml-auto shrink-0 text-xs text-ink-muted">
            {needle && `${visible.length} of `}
            {countOf(projects.length, showAllSpaces ? "Space" : "project")}
          </span>
        </div>
      </header>

      {projectsQuery.isError ? (
        <div className="p-4">
          <LoadError
            message="Could not load your projects."
            onRetry={() => void projectsQuery.refetch()}
          />
        </div>
      ) : projectsQuery.isPending ? (
        <p className="p-6 text-sm text-ink-secondary">Loading projects...</p>
      ) : projects.length === 0 ? (
        <p className="p-6 text-sm text-ink-secondary">
          No projects yet. Create a project inside any Space, or create a Space with the Project
          template, to track it here.
        </p>
      ) : visible.length === 0 ? (
        <p className="p-6 text-sm text-ink-secondary">
          No projects match “<Bidi>{searchText.trim()}</Bidi>”.{" "}
          <button type="button" onClick={() => setSearchText("")} className="text-link underline">
            Clear
          </button>
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[40rem] border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-border-subtle bg-surface-card/40 text-ink-muted">
                <th scope="col" className="px-3 py-2 font-medium">
                  Project
                </th>
                <th scope="col" className="px-3 py-2 font-medium">
                  Open
                </th>
                <th scope="col" className="px-3 py-2 font-medium">
                  Last 7 days
                </th>
                <th scope="col" className="px-3 py-2 font-medium">
                  Next due
                </th>
                <th scope="col" className="px-3 py-2 font-medium">
                  Done by
                </th>
                <th scope="col" className="px-3 py-2 font-medium">
                  Last change
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-subtle">
              {visible.map((project) => {
                const sub = project.project ?? null;
                const rowKey = sub ? `project:${sub.id}` : `space:${project.space.id}`;
                const progress = describeProjectProgress(project.doneItems, project.totalItems);
                const target = project.targetDate
                  ? describeTargetDate(project.targetDate, todayKey, { style: "short" })
                  : null;
                const nextDueDay = project.nextDue?.dueAt.slice(0, 10) ?? null;
                const nextDueOverdue = nextDueDay !== null && nextDueDay < todayKey;
                return (
                  <tr key={rowKey} className="align-top hover:bg-surface-hover/30">
                    <td className="px-3 py-2.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {sub ? (
                          <Link
                            to="/s/$slug/p/$projectSlug"
                            params={{ slug: project.space.slug, projectSlug: sub.slug }}
                            className="inline-flex max-w-full items-center gap-2 font-medium text-ink-primary focus-visible:outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-accent"
                          >
                            <span
                              className="h-2.5 w-2.5 shrink-0 rounded-full"
                              style={{ backgroundColor: sub.color }}
                            />
                            <Bidi className="b4-bidi truncate">{sub.name}</Bidi>
                          </Link>
                        ) : (
                          <Link
                            to="/s/$slug"
                            params={{ slug: project.space.slug }}
                            search={{ view: "overview" }}
                            className="inline-flex max-w-full items-center gap-2 font-medium text-ink-primary focus-visible:outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-accent"
                          >
                            <span
                              className="h-2.5 w-2.5 shrink-0 rounded-full"
                              style={{ backgroundColor: project.space.color }}
                            />
                            <Bidi className="b4-bidi truncate">{project.space.name}</Bidi>
                          </Link>
                        )}
                        {sub && (
                          <>
                            <Link
                              to="/s/$slug"
                              params={{ slug: project.space.slug }}
                              className="inline-flex items-center gap-1 rounded-full border border-border-subtle bg-surface-card px-1.5 py-0.5 text-2xs text-ink-secondary hover:border-border-strong hover:text-ink-primary"
                            >
                              <span
                                className="h-1.5 w-1.5 shrink-0 rounded-full"
                                style={{ backgroundColor: project.space.color }}
                              />
                              <Bidi className="b4-bidi truncate">{project.space.name}</Bidi>
                            </Link>
                            <ProjectStatusBadge status={sub.status} />
                          </>
                        )}
                      </div>
                      <p className="mt-0.5 text-2xs text-ink-secondary">
                        <span className="tabular-nums">{progress ?? "No items yet"}</span>
                        {project.isQuiet && (
                          <span className="text-ink-muted"> · Standing still</span>
                        )}
                      </p>
                    </td>
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      <span className="font-medium text-ink-primary tabular-nums">
                        {project.openItems}
                      </span>
                      {project.inProgressItems > 0 ? (
                        <p className="mt-0.5 text-2xs text-ink-muted tabular-nums">
                          {project.inProgressItems} in progress
                        </p>
                      ) : project.openItems === 0 && project.doneItems > 0 ? (
                        <p className="mt-0.5 text-2xs text-ink-muted">All done</p>
                      ) : null}
                    </td>
                    <td className="px-3 py-2.5 whitespace-nowrap text-ink-secondary tabular-nums">
                      {project.doneLast7Days > 0 ? `${project.doneLast7Days} done` : "0"}
                    </td>
                    <td className="max-w-52 px-3 py-2.5">
                      {project.nextDue && nextDueDay ? (
                        <div>
                          <button
                            type="button"
                            onClick={() => {
                              if (project.nextDue) onOpenItem(project.nextDue.itemId);
                            }}
                            className="block max-w-full truncate text-left text-ink-primary focus-visible:outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-accent"
                          >
                            <Bidi className="b4-bidi">{project.nextDue.title}</Bidi>
                          </button>
                          <p
                            className={`mt-0.5 text-2xs tabular-nums ${
                              nextDueOverdue ? "text-warning" : "text-ink-muted"
                            }`}
                          >
                            {formatTargetDateLabel(nextDueDay, todayKey, "short")}
                            {project.overdueCount > 0 && ` · ${project.overdueCount} overdue`}
                          </p>
                        </div>
                      ) : (
                        <span className="text-ink-muted">—</span>
                      )}
                    </td>
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      {target ? (
                        <div>
                          <span className="text-ink-primary">{target.dateLabel}</span>
                          <span className="text-ink-muted"> · {target.relativeLabel}</span>
                          {project.dueAfterTargetCount > 0 && (
                            <p className="mt-0.5 text-2xs text-ink-secondary">
                              {describeItemsDueAfterTarget(project.dueAfterTargetCount)}
                            </p>
                          )}
                        </div>
                      ) : !project.isProject ? (
                        <span className="text-ink-muted">
                          {TEMPLATE_LABELS[project.space.template]}
                        </span>
                      ) : (
                        <span className="text-ink-muted">—</span>
                      )}
                    </td>
                    <td className="px-3 py-2.5 whitespace-nowrap text-ink-secondary">
                      {formatActivity(project.lastActivityAt, todayKey)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

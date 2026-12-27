import type { IProjectInfo } from '@omnitron-dev/omnitron/dto/services';
import type { DirectoryFilter } from 'src/stores/project.store';

export const directoryFilters = {
  all: 'All', active: 'Active', idle: 'None active', imported: 'Imported',
} satisfies Record<DirectoryFilter, string>;

export function describeProject(project: IProjectInfo) {
  const title = project.displayName?.trim() || project.name;
  const enabled = project.enabledStacks ?? [];
  const imports = (project.configurations ?? []).filter(source => source.runtimeProject !== project.name);
  const imported = imports.reduce((count, source) => count + Object.keys(source.stacks).length, 0);
  // Only catalogue fields. Looking up every project's stacks would fan out to
  // node readers, including projects that the operator never selected.
  const hints = [
    ...enabled.map(name => 'Enabled · ' + name),
    ...imports.flatMap(source => [
      ...Object.entries(source.stacks).map(([from, to]) => source.name + ' · ' + from + ' → ' + to),
      source.name + ' · ' + source.path,
    ]),
    project.path,
  ];
  const names = (title + ' ' + project.name).toLowerCase();
  const search = [names, ...hints].join(' ').toLowerCase();
  return { project, title, enabled, imported, imports, names, hints, search };
}

export type ProjectEntry = ReturnType<typeof describeProject>;

export function findProjects(index: ProjectEntry[], query: string, filter: DirectoryFilter) {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const counts = { all: 0, active: 0, idle: 0, imported: 0 };
  const matches = [];
  for (const entry of index) {
    if (!terms.every(term => entry.search.includes(term))) continue;
    const state = entry.project.runningStacks > 0 ? 'active' : 'idle';
    counts.all++;
    counts[state]++;
    if (entry.imported) counts.imported++;
    if (filter === 'all' || filter === state || (filter === 'imported' && entry.imported)) matches.push(entry);
  }
  return { matches, counts, terms };
}

/** A fresh catalogue is required even while a review dialog is open. */
export function reviewBlocker(before: IProjectInfo, current?: IProjectInfo): string | null {
  if (!current || before.catalogRevision !== current.catalogRevision || before.path !== current.path ||
      before.registeredAt !== current.registeredAt || before.name !== current.name)
    return 'The project catalogue changed. Close this dialog and review the registration again.';
  if (!current.reviewedProjectChanges || !current.catalogRevision)
    return 'This controller cannot verify registration changes. Update the controller to edit or remove a project.';
  if (current.runningStacks > 0) return 'Stop the active stacks before changing the path or removing this project.';
  if ((current.configurations?.length ?? 0) > 1)
    return 'Detach imported configurations before moving or removing this project.';
  return null;
}

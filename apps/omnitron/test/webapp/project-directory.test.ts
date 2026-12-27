import { expect, it } from 'vitest';
import type { IProjectInfo } from '../../src/shared/dto/project.js';
import { describeProject, findProjects, reviewBlocker } from '../../webapp/src/utils/project-directory.js';

const project: IProjectInfo = {
  name: 'lab', displayName: 'Research', path: '/design/unpublished', enabledStacks: ['west'],
  runningStacks: 0, totalStacks: 2, registeredAt: '2026-01-02T00:00:00.000Z',
  catalogRevision: 'b'.repeat(64), reviewedProjectChanges: true,
};

it('finds a public or original stack name, label and path without treating enabled as running', () => {
  const index = [project, {
    ...project, name: 'lab-online', runningStacks: 1,
    configurations: [
      { runtimeProject: 'lab-online', name: 'default', path: project.path, stacks: {} },
      { runtimeProject: 'legacy', name: 'Archive', path: '/volume/backup', stacks: { local: 'old' } },
    ],
  }].map(describeProject);
  expect(findProjects(index, '  LAB  west ', 'all').counts).toEqual({ all: 2, active: 1, idle: 1, imported: 1 });
  for (const term of ['archive', 'backup', 'local', 'old', 'ONLINE Research']) {
    expect(findProjects(index, term, 'imported').matches).toEqual([index[1]]);
  }
  expect(findProjects(index, 'design', 'idle').matches).toEqual([index[0]]);
  expect(findProjects(index, 'backup', 'idle').matches).toEqual([]);
});

it('requires the current exact registration and write support before committing a reviewed change', () => {
  expect(reviewBlocker(project, { ...project })).toBeNull();
  expect(reviewBlocker(project)).toMatch(/changed/);
  for (const field of ['name', 'registeredAt', 'path', 'catalogRevision']) {
    expect(reviewBlocker(project, { ...project, [field]: 'other' })).toMatch(/changed/);
  }
  const legacy = { ...project };
  delete legacy.reviewedProjectChanges;
  expect(reviewBlocker(legacy, legacy)).toMatch(/controller/);
  expect(reviewBlocker(project, { ...project, runningStacks: 1 })).toMatch(/active/);
});

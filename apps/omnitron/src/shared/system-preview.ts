import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

export const previewComponent = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const names = z.array(z.string().min(1)).refine(items => new Set(items).size === items.length);
const preview = z.strictObject({
  project: previewComponent, stack: previewComponent, checkedAt: z.iso.datetime(), keepInfrastructure: z.literal(true), digest,
  targets: z.tuple([z.strictObject({
    node: z.literal('local'), inventorySha256: digest.optional(), definitionSha256: digest,
    runtime: z.strictObject({ project: previewComponent, stack: previewComponent, phase: z.literal('running'), revision: z.int().nonnegative() }),
    applications: names, containers: names,
  })]),
  backupWindow: z.strictObject({
    target: digest, minutes: z.int().min(1).max(60),
    infrastructure: z.strictObject({
      digest, schemaScope: z.enum(['node', 'enrolled-node', 'all']), database: digest.nullable(),
      coldStackAdmissionProtocol: z.literal(1).optional(), runtimeRestartProtocol: z.literal(1).optional(),
      containers: z.array(z.strictObject({ name: previewComponent, id: digest })),
    }),
  }),
});
const result = z.strictObject({ revision: z.int().positive().max(Number.MAX_SAFE_INTEGER - 2),
  reports: z.tuple([preview, preview]) });

// Both reads are advisory. Xec still replays the stop digest against independent
// generation evidence before the admission of any deployment.
export function checkedPairPreview(data: unknown, scope: { project: string; stack: string }, artifacts?: [string, string]) {
  const parsed = result.parse(data);
  const [a, b] = parsed.reports;
  const left = a.backupWindow.infrastructure, right = b.backupWindow.infrastructure;
  const resources = new Set(left.containers.map(row => row.name));
  if (parsed.reports.some((item, i) => item.project !== scope.project || item.stack !== scope.stack ||
      (artifacts && item.backupWindow.target !== artifacts[i])) ||
      a.backupWindow.target === b.backupWindow.target || a.backupWindow.minutes !== b.backupWindow.minutes ||
      a.digest !== b.digest || !isDeepStrictEqual(a.targets, b.targets) ||
      left.schemaScope !== right.schemaScope || left.database !== right.database || !isDeepStrictEqual(left.containers, right.containers) ||
      resources.size !== left.containers.length || new Set([left.database, ...left.containers.map(c => c.id)]).size !== resources.size + 1 ||
      a.targets[0].containers.some(name => !resources.has(name)))
    throw Error('The two runtime previews do not identify the same running stack and retained resources');
  return parsed;
}

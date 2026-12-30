import type { BackupDatabaseFreshness, BackupRecord, BackupStackCoverage } from '../shared/dto/backups.js';
import { nextCronDelay, type SchedulePlan } from './backup-schedule.js';

/** Deliberately exclude paths and archive identifiers from the diagnostic inputs. */
export interface BackupIndexEntry {
  app: string;
  bytes: number;
  at: number;
  meta: Pick<BackupRecord, 'project' | 'stack' | 'scope'> & { type?: string };
}

/** Compare each database's own newest completed dump against every applicable
 * schedule. A successful sibling or a later object export cannot cover a gap. */
export function databaseFreshness(
  stacks: readonly BackupStackCoverage[],
  inventoryIncomplete: boolean,
  plans: ReadonlyMap<string, SchedulePlan | null>,
  index: readonly BackupIndexEntry[] | null,
  now: number
): BackupDatabaseFreshness {
  const result: BackupDatabaseFreshness = {
    source: 'postgres-index',
    checkedAt: new Date(now).toISOString(),
    inventoryIncomplete,
    unreachableStacks: 0,
    withinSchedule: 0,
    overdue: 0,
    missing: 0,
    unscheduled: 0,
    excluded: 0,
    unconfirmed: 0,
  };
  const newest = new Map<string, number>();
  for (const { app, bytes, at, meta } of index ?? []) {
    if (meta.type !== 'postgres' || meta.scope !== 'stack' || !meta.project || !meta.stack) continue;
    if (!Number.isSafeInteger(bytes) || bytes <= 0 || !Number.isFinite(at) || at > now) continue;
    const key = JSON.stringify([meta.project, meta.stack, app]);
    if (at > (newest.get(key) ?? -Infinity)) newest.set(key, at);
  }

  // As in resolveDbTarget, a bare name must identify one reachable database.
  const names = new Map<string, number>();
  for (const stack of stacks) {
    if (stack.notBackedUp) result.unreachableStacks++;
    for (const name of stack.databases) names.set(name, (names.get(name) ?? 0) + 1);
  }
  for (const stack of stacks) {
    for (const name of stack.databases) {
      if (stack.excludedFromSchedules?.includes(name)) {
        result.excluded++;
        continue;
      }
      const targets = ['all', 'full', `${stack.project}/${stack.stack}/${name}`];
      if (name !== 'omnitron-pg' && !targets.includes(name) && plans.has(name)) {
        if (names.get(name) !== 1 || inventoryIncomplete) {
          result.unconfirmed++;
          continue;
        }
        targets.push(name);
      }
      const matches = targets.filter((target) => plans.has(target)).map((target) => plans.get(target));
      if (!matches.length) {
        result.unscheduled++;
        continue;
      }
      if (!index || matches.some((plan) => !plan)) {
        result.unconfirmed++;
        continue;
      }
      const last = newest.get(JSON.stringify([stack.project, stack.stack, name]));
      if (last === undefined) {
        result.missing++;
        continue;
      }
      try {
        const elapsed = now - last;
        const due = matches.some(
          (plan) =>
            plan &&
            elapsed >= (plan.kind === 'interval' ? plan.intervalMs : nextCronDelay(plan.expression, new Date(last)))
        );
        if (due) result.overdue++;
        else result.withinSchedule++;
      } catch {
        result.unconfirmed++;
      }
    }
  }
  return result;
}

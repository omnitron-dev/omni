import { afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseManager } from '@omnitron-dev/titan-database';
import { MigrationRunner } from '@omnitron-dev/titan-database/migration';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { LiveEditService } from '../src/live/live-edit.service.js';
import { lumenAuthoringMigration, lumenCollaborationMigration, lumenRevisionHistoryMigration, lumenDiscussionMigration } from '../src/live/migration.js';
import { lumenSuggestionMigration } from '../src/live/suggestion-migration.js';
import { lumenNotificationMigration } from '../src/live/notification-migration.js';
import { lumenWorkflowMigration } from '../src/live/workflow-migration.js';
import { lumenInboxMigration } from '../src/live/inbox-migration.js';
import { lumenStageMigration } from '../src/live/stage-migration.js';
import { lumenReminderMigration } from '../src/live/reminder-migration.js';
import { lumenEscalationMigration } from '../src/live/reminder-escalation-migration.js';
import { lumenRouteMigration } from '../src/live/route-migration.js';
import { lumenReviewerLoadMigration } from '../src/live/reviewer-load-migration.js';
import { lumenRebalanceMigration } from '../src/live/rebalance-migration.js';
import type { LumenAuthoringDatabase } from '../src/live/schema.js';
import type { LiveEditActor, LiveEditServiceOptions } from '../src/types.js';

const managers: DatabaseManager[] = [];
/** The production interval runner; import it only for lifecycle tests. */
export async function startReviewScheduler() {
  const { SchedulerService } = await import('../../titan-scheduler/src/scheduler.service.js');
  const { SchedulerExecutor } = await import('../../titan-scheduler/src/scheduler.executor.js');
  const { SchedulerRegistry } = await import('../../titan-scheduler/src/scheduler.registry.js');
  const config = { enabled: true };
  const scheduler = new SchedulerService(new SchedulerRegistry(config), new SchedulerExecutor(config), config);
  await scheduler.onInit();
  return scheduler;
}

const directories: string[] = [];
export const admin: LiveEditActor = { userId: 'verified-admin', roles: ['admin'] };
export const writer: LiveEditActor = { userId: 'verified-public-writer', roles: ['anonymous'] };
export const hash = (content: string) => createHash('sha256').update(content).digest('hex');

afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.closeAll();
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

export async function openAuthoringDatabase(filename?: string, migrate = true): Promise<{ manager: DatabaseManager; filename: string }> {
  if (!filename) {
    const directory = await mkdtemp(join(tmpdir(), 'lumen-authoring-')); directories.push(directory);
    filename = join(directory, 'documents.sqlite');
  }
  const manager = new DatabaseManager({ connection: { dialect: 'sqlite', connection: filename } }, createNullLogger());
  managers.push(manager);
  await manager.init();
  if (migrate) await new MigrationRunner(await manager.getConnection<LumenAuthoringDatabase>(), [
    lumenAuthoringMigration, lumenCollaborationMigration, lumenRevisionHistoryMigration, lumenDiscussionMigration, lumenSuggestionMigration, lumenNotificationMigration,
    lumenWorkflowMigration, lumenInboxMigration, lumenStageMigration, lumenReminderMigration, lumenEscalationMigration, lumenRouteMigration,
    lumenReviewerLoadMigration, lumenRebalanceMigration,
  ], {
    useTransactions: true, advisoryLock: false, enforceChecksums: true,
  }).up();
  return { manager, filename };
}

export async function createAuthoringFixture(options: Partial<LiveEditServiceOptions> = {}) {
  const { manager, filename } = await openAuthoringDatabase();
  const configuration = { corpusId: 'test-corpus', ...options };
  return { live: new LiveEditService(configuration, manager), manager, filename, options: configuration };
}

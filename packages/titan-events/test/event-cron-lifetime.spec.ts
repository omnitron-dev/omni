import 'reflect-metadata';
import { getTasks, type ScheduledTask } from 'node-cron';
import { describe, expect, it } from 'vitest';
import { EnhancedEventEmitter } from '@omnitron-dev/eventemitter';
import { EventSchedulerService } from '../src/event-scheduler.service.js';

function schedule(service: EventSchedulerService): { id: string; task: ScheduledTask } {
  const before = new Set(getTasks().keys());
  const id = service.scheduleCron('tick', {}, '0 0 1 1 *');
  const added = [...getTasks().values()].filter(task => !before.has(task.id));
  expect(added).toHaveLength(1);
  return { id, task: added[0]! };
}

describe('event cron registry lifetime', () => {
  it('releases only cancelled tasks and clears the rest on disposal or destruction', async () => {
    const service = new EventSchedulerService(new EnhancedEventEmitter());
    const other = new EventSchedulerService(new EnhancedEventEmitter());
    try {
      const first = schedule(service);
      const second = schedule(service);
      const independent = schedule(other);
      expect(service.cancelJob(first.id)).toBe(true);
      expect(getTasks().has(first.task.id)).toBe(false);
      expect(getTasks().has(second.task.id)).toBe(true);
      service.dispose();
      expect(getTasks().has(second.task.id)).toBe(false);
      const replacement = schedule(service);
      await service.onDestroy();
      expect(getTasks().has(replacement.task.id)).toBe(false);
      expect(getTasks().get(independent.task.id)).toBe(independent.task);
    } finally {
      await service.onDestroy();
      await other.onDestroy();
    }
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { migrationLockKey, type MigrationCliContext, type MigrationSqlClient } from '../../src/exports/migration.js';
import { checksum } from './fixtures/001_notes.js';
import { invoke } from './cli-fixture.js';

const wire = vi.hoisted(() => ({
  checkout: vi.fn(), release: vi.fn(), end: vi.fn(), query: vi.fn(),
}));
vi.mock('pg', () => ({
  Pool: class {
    on() {}
    async connect() {
      wire.checkout();
      return { release: wire.release, query: wire.query };
    }
    end = wire.end;
  },
}));

describe('PostgreSQL migration CLI session', () => {
  let applied: boolean, recorded: string | null, available: boolean, held: boolean, readOnly: boolean;
  const statements = () => wire.query.mock.calls.map(([text]) => String(text).trim().replace(/\s+/g, ' '));
  beforeEach(() => {
    applied = true;
    recorded = checksum!;
    available = true;
    held = true;
    readOnly = false;
    wire.query.mockImplementation(async (text: string) => {
      if (text.includes('pg_try_advisory_lock')) return { rows: [{ locked: available }] };
      if (text.includes('pg_advisory_unlock')) return { rows: [{ pg_advisory_unlock: true }] };
      if (text.startsWith('start transaction')) readOnly = text.includes('read only');
      if (text.includes('pg_catalog.pg_locks')) return { rows: held ? [{ readOnly }] : [] };
      if (text.includes('pg_catalog.pg_attribute')) return { rows: [{ name: 'name' }, { name: 'executed_at' }] };
      if (text.startsWith('select') && text.includes('from "migration_checksums"')) return { rows: applied ? [{ name: '001_notes', checksum: recorded }] : [] };
      if (text.startsWith('select') && text.includes('from "migrations"')) return { rows: applied ? [{ name: '001_notes' }] : [] };
      if (text.startsWith('insert into "migrations"')) applied = true;
      if (text.startsWith('delete from "migrations"')) applied = false;
      return { command: text.toUpperCase(), rows: [] };
    });
  });

  it.each(['up', 'redo'] as const)('keeps one lock across %s and the online phase', async command => {
    let borrowed: MigrationSqlClient | undefined;
    const afterMigration = vi.fn(async (context: MigrationCliContext) => {
      borrowed = context.client;
      await context.client.query('create index concurrently notes_writer on notes(writer)');
    });
    const { code, logs } = await invoke([command], { afterMigration });
    expect(code, logs).toBe(0);
    expect(afterMigration).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      command, readOnly: false, advisoryLockKey: migrationLockKey('postgres'),
      executed: command === 'up' ? [] : ['001_notes'], skipped: command === 'up' ? ['001_notes'] : [],
      rolledBack: command === 'up' ? [] : ['001_notes'],
    }));
    const sql = statements();
    expect(sql.filter(s => s.includes('advisory_lock(') || s.includes('advisory_unlock('))).toHaveLength(2);
    expect(sql.at(0)).toMatch(/pg_try_advisory_lock/);
    expect(sql.at(-3)).toMatch(/create index concurrently/);
    expect(sql.at(-1)).toMatch(/pg_advisory_unlock/);
    expect(sql.filter(s => s === 'commit')).toHaveLength(command === 'redo' ? 2 : 0);
    expect(wire.checkout).toHaveBeenCalledOnce();
    expect(wire.release).toHaveBeenCalledOnce();
    expect(wire.end).toHaveBeenCalledOnce();
    await expect(borrowed!.query('select 1')).rejects.toThrow('session has ended');
  });

  it.each(['status', 'verify'])('runs %s and its hook in a single read-only snapshot', async command => {
    const afterMigration = vi.fn(async ({ client }: MigrationCliContext) => { await client.query('select 1'); });
    const { code, logs } = await invoke([command], { afterMigration, advisoryLockKey: 123n });
    expect(code, logs).toBe(0);
    expect(afterMigration).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ readOnly: true, command, advisoryLockKey: 123n }));
    expect(statements()[1]).toBe('start transaction isolation level repeatable read read only');
    expect(statements().slice(-4)).toEqual(['select 1', expect.stringMatching(/pg_locks/), 'commit', expect.stringMatching(/pg_advisory_unlock/)]);
    expect(wire.checkout).toHaveBeenCalledOnce();
  });

  it.each(['up', 'redo', 'verify'])('refuses %s before any callback or mutation on checksum drift', async command => {
    recorded = 'wrong';
    const afterMigration = vi.fn();
    expect((await invoke([command], { afterMigration })).code).toBe(2);
    expect(afterMigration).not.toHaveBeenCalled();
    expect(statements().some(s => /^(insert|create|update|delete|drop)/i.test(s))).toBe(false);
    expect(wire.release).toHaveBeenCalledOnce();
  });

  it('never adopts missing checksums to satisfy an online phase', async () => {
    recorded = null;
    const afterMigration = vi.fn();
    expect((await invoke(['up'], { afterMigration })).code).toBe(2);
    expect(afterMigration).not.toHaveBeenCalled();
    expect(statements().some(s => /^insert/.test(s))).toBe(false);
  });

  it('rejects disabled checksums and a missing or contended lock', async () => {
    const afterMigration = vi.fn();
    expect((await invoke(['--no-checksums'], { afterMigration })).code).toBe(2);
    expect((await invoke([], { afterMigration, advisoryLockKey: null })).code).toBe(2);
    expect(wire.checkout).not.toHaveBeenCalled();
    available = false;
    expect((await invoke(['status'], { afterMigration, lockTimeoutMs: 1 })).code).toBe(2);
    expect(wire.release).toHaveBeenCalledOnce();
    expect(afterMigration).not.toHaveBeenCalled();
    expect(statements().every(s => s.includes('pg_try_advisory_lock'))).toBe(true);
  });

  it('does not execute the hook for down, an empty redo, or an unsupported reset', async () => {
    const afterMigration = vi.fn();
    expect((await invoke(['down'], { afterMigration })).code).toBe(0);
    expect((await invoke(['redo'], { afterMigration })).code).toBe(0);
    await expect(invoke(['reset'], { afterMigration })).rejects.toThrow('Unknown migration command');
    expect(afterMigration).not.toHaveBeenCalled();
  });

  it('never reacquires a lock lost by the migrator or reports success after the hook loses it', async () => {
    const afterMigration = vi.fn(async () => { held = false; });
    held = false;
    expect((await invoke([], { afterMigration })).code).toBe(1);
    expect(afterMigration).not.toHaveBeenCalled();
    held = true;
    expect((await invoke([], { afterMigration })).code).toBe(1);
    expect(afterMigration).toHaveBeenCalledOnce();
    expect(statements().filter(s => s.includes('pg_try_advisory_lock'))).toHaveLength(2);
  });

  it('reports committed migrations on hook failure and a later up skips them', async () => {
    applied = false;
    const afterMigration = vi.fn().mockRejectedValueOnce(Error('index interrupted')).mockResolvedValueOnce(undefined);
    const failure = await invoke([], { afterMigration });
    expect(failure.code).toBe(1);
    expect(failure.logs).toContain('commits remain in place');
    expect(failure.logs).toContain('index interrupted');
    expect(failure.logs).not.toContain('Done');
    expect(statements().at(-1)).toMatch(/pg_advisory_unlock/);
    expect(wire.release).toHaveBeenCalledOnce();
    expect(wire.end).toHaveBeenCalledOnce();
    expect((await invoke([], { afterMigration })).code).toBe(0);
    expect(afterMigration).toHaveBeenLastCalledWith(expect.objectContaining({ executed: [], skipped: ['001_notes'] }));
    expect(statements().filter(s => s.startsWith('create table notes'))).toHaveLength(1);
  });

  it('rolls back the read-only transaction and releases the lock if the hook fails', async () => {
    const afterMigration = vi.fn().mockRejectedValue(Error('incomplete index'));
    const result = await invoke(['verify'], { afterMigration });
    expect(result.code).toBe(1);
    expect(statements().slice(-2)).toEqual(['rollback', expect.stringMatching(/pg_advisory_unlock/)]);
    expect(wire.release).toHaveBeenCalledOnce();
    expect(wire.end).toHaveBeenCalledOnce();
  });

  describe('opt-in committed migration prefix', () => {
    const through = '001_notes';

    it.each(['up', 'redo'] as const)('orders %s commit, prefix and final work under one session lock', async command => {
      applied = command === 'redo';
      const run = vi.fn(async ({ client }: MigrationCliContext) => {
        await client.query('create index concurrently notes_writer on notes(writer)');
      });
      const afterMigration = vi.fn(async ({ client }: MigrationCliContext) => {
        await client.query('select writer from notes');
      });
      const result = await invoke([command], { afterMigrationPrefix: { through, run }, afterMigration, advisoryLockKey: 314n });
      expect(result.code, result.logs).toBe(0);
      const expected = expect.objectContaining({
        command, readOnly: false, advisoryLockKey: 314n, executed: [through], skipped: [],
        rolledBack: command === 'redo' ? [through] : [],
        status: expect.objectContaining({ executed: [expect.objectContaining({ name: through, checksum })], pending: [] }),
      });
      expect(run).toHaveBeenCalledExactlyOnceWith(expected);
      expect(afterMigration).toHaveBeenCalledExactlyOnceWith(expected);
      const sql = statements();
      const index = sql.findIndex(s => s.startsWith('create index concurrently'));
      expect(sql.filter(s => s === 'commit')).toHaveLength(command === 'redo' ? 2 : 1);
      expect(sql.lastIndexOf('commit')).toBeLessThan(index);
      expect(index).toBeLessThan(sql.indexOf('select writer from notes'));
      expect(sql.filter(s => s.includes('pg_try_advisory_lock'))).toHaveLength(1);
      expect(sql.filter(s => s.includes('pg_advisory_unlock'))).toHaveLength(1);
      expect(sql.at(-1)).toMatch(/pg_advisory_unlock/);
      expect(wire.checkout).toHaveBeenCalledOnce();
      expect(wire.release).toHaveBeenCalledOnce();
      await expect(run.mock.calls[0]![0].client.query('select 1')).rejects.toThrow('session has ended');
    });

    it('runs a standalone prefix hook on an already applied default up', async () => {
      const run = vi.fn();
      const result = await invoke([], { afterMigrationPrefix: { through, run } });
      expect(result.code, result.logs).toBe(0);
      expect(run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        command: 'up', advisoryLockKey: migrationLockKey('postgres'), executed: [], skipped: [through],
      }));
      expect(statements().some(s => s.startsWith('create table notes'))).toBe(false);
      expect(wire.checkout).toHaveBeenCalledOnce();
      expect(wire.release).toHaveBeenCalledOnce();
    });

    it('retries interrupted prefix work on a skipped up without repeating committed DDL or losing the final hook', async () => {
      applied = false;
      const run = vi.fn().mockRejectedValueOnce(Error('prefix interrupted')).mockResolvedValueOnce(undefined);
      const afterMigration = vi.fn();
      const options = { afterMigrationPrefix: { through, run }, afterMigration };
      const failure = await invoke(['up'], options);
      expect(failure.code).toBe(1);
      expect(failure.logs).toContain('prefix interrupted');
      expect(failure.logs).toContain('commits remain in place');
      expect(failure.logs).not.toContain('Done');
      expect(afterMigration).not.toHaveBeenCalled();
      expect(statements().at(-1)).toMatch(/pg_advisory_unlock/);
      expect(applied).toBe(true);
      const retry = await invoke(['up'], options);
      expect(retry.code, retry.logs).toBe(0);
      const skipped = expect.objectContaining({ command: 'up', executed: [], skipped: [through], rolledBack: [] });
      expect(run).toHaveBeenCalledTimes(2);
      expect(run).toHaveBeenLastCalledWith(skipped);
      expect(afterMigration).toHaveBeenCalledExactlyOnceWith(skipped);
      expect(statements().filter(s => s.startsWith('create table notes'))).toHaveLength(1);
      expect(wire.release).toHaveBeenCalledTimes(2);
    });

    it.each(['status', 'verify'])('skips prefix work during %s and keeps final inspection read-only', async command => {
      const run = vi.fn(), afterMigration = vi.fn();
      const result = await invoke([command], { afterMigrationPrefix: { through, run }, afterMigration });
      expect(result.code, result.logs).toBe(0);
      expect(run).not.toHaveBeenCalled();
      expect(afterMigration).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ command, readOnly: true }));
      expect(statements()[1]).toBe('start transaction isolation level repeatable read read only');
    });

    it('skips the prefix on down and on redo without any applied migration', async () => {
      const run = vi.fn();
      const options = { afterMigrationPrefix: { through, run } };
      expect((await invoke(['down'], options)).code).toBe(0);
      expect(applied).toBe(false);
      expect((await invoke(['redo'], options)).code).toBe(0);
      expect(run).not.toHaveBeenCalled();
      expect(applied).toBe(false);
    });

    it.each(['up', 'redo'])('refuses an unknown boundary before %s can alter the history', async command => {
      applied = command === 'redo';
      const run = vi.fn(), afterMigration = vi.fn();
      const result = await invoke([command], { afterMigrationPrefix: { through: '002_missing', run }, afterMigration });
      expect(result.code, result.logs).toBe(2);
      expect(applied).toBe(command === 'redo');
      expect(statements().some(s => /^(insert|create|update|delete|drop)/i.test(s))).toBe(false);
      expect(run).not.toHaveBeenCalled();
      expect(afterMigration).not.toHaveBeenCalled();
    });

    it('requires checksum enforcement and an available advisory lock even with only a prefix hook', async () => {
      const run = vi.fn();
      const afterMigrationPrefix = { through, run };
      expect((await invoke(['up', '--no-checksums'], { afterMigrationPrefix })).code).toBe(2);
      expect((await invoke(['up'], { afterMigrationPrefix, advisoryLockKey: null })).code).toBe(2);
      expect(wire.checkout).not.toHaveBeenCalled();
      available = false;
      expect((await invoke(['up'], { afterMigrationPrefix, lockTimeoutMs: 1 })).code).toBe(2);
      expect(statements().every(s => s.includes('pg_try_advisory_lock'))).toBe(true);
      expect(wire.release).toHaveBeenCalledOnce();
      expect(run).not.toHaveBeenCalled();
    });

    it('refuses checksum adoption and rechecks the committed history after prefix work', async () => {
      const run = vi.fn(async () => { recorded = 'changed'; });
      const afterMigration = vi.fn();
      const options = { afterMigrationPrefix: { through, run }, afterMigration };
      recorded = null;
      expect((await invoke(['up'], options)).code).toBe(2);
      expect(run).not.toHaveBeenCalled();
      recorded = checksum!;
      expect((await invoke(['up'], options)).code).toBe(2);
      expect(run).toHaveBeenCalledOnce();
      expect(afterMigration).not.toHaveBeenCalled();
      expect(statements().some(s => s.startsWith('insert into "migration_checksums"'))).toBe(false);
    });

    it('does not continue or reacquire a lock lost inside the prefix callback', async () => {
      const run = vi.fn(async () => { held = false; });
      const afterMigration = vi.fn();
      const result = await invoke(['up'], { afterMigrationPrefix: { through, run }, afterMigration });
      expect(result.code).toBe(1);
      expect(run).toHaveBeenCalledOnce();
      expect(afterMigration).not.toHaveBeenCalled();
      expect(statements().filter(s => s.includes('pg_try_advisory_lock'))).toHaveLength(1);
      expect(wire.release).toHaveBeenCalledOnce();
    });
  });
});

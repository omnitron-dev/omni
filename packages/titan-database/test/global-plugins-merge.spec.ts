import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { describe, expect, it, vi } from 'vitest';
import { DatabaseManager } from '../src/database.manager.js';

const connection = { dialect: 'sqlite', connection: ':memory:' } as const;

describe('global connection plugins', () => {
  it('applies both declarations once to each connection before publication, including recovery', async () => {
    const onInit = vi.fn(), onDestroy = vi.fn();
    const db = new DatabaseManager({
      connection,
      connections: { replica: connection },
      healthCheck: false,
      plugins: { builtIn: { timestamps: true } },
      kysera: { plugins: ['soft-delete', { name: 'observer', version: '1.0.0', onInit, onDestroy }] },
    }, createNullLogger());
    const chains: string[][] = [];
    db.on('database.connected', event => {
      chains.push(db.getConnectionPlugins(event.connection).map(plugin => plugin.name).sort());
    });
    try {
      await db.init();
      const replica = db.getConnectionPlugins('replica');
      for (const plugin of db.getConnectionPlugins().filter(p => p.name !== 'observer')) {
        expect(replica).not.toContain(plugin);
      }
      await db['reconnect']('default');
      const expected = ['@kysera/soft-delete', '@kysera/timestamps', 'observer'];
      expect(chains).toEqual([expected, expected, expected]);
      expect(onInit).toHaveBeenCalledTimes(3);
      expect(onDestroy).toHaveBeenCalledOnce();
    } finally { await db.closeAll(); }
    expect(onDestroy).toHaveBeenCalledTimes(3);
  });

  it('refuses an explicitly requested RLS plugin without a schema', async () => {
    const db = new DatabaseManager({ connection, kysera: { plugins: ['rls'] } }, createNullLogger());
    try {
      await expect(db.init()).rejects.toThrow(/schema/);
      expect(db.getConnectionNames()).toEqual([]);
    } finally { await db.closeAll(); }
  });
});

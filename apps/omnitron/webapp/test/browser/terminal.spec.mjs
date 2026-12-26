import { test, expect, stubInventory } from './fixtures.mjs';

test('split SSH keeps focus and input on the selected session, including with a third tab', async ({ page, url }) => {
  const sessions = [], writes = [];
  const end = Promise.withResolvers();
  await stubInventory(page, {
    'OmnitronNodes.listNodes': [{ id: 'remote', name: 'Remote', host: 'remote.test', sshUser: 'ops', isLocal: false }],
    'OmnitronTerminal.capabilities': { enabled: true, maxSessions: 32, maxSessionsPerOwner: 8,
      idleTimeoutMs: 900000, absoluteTimeoutMs: 28800000, disconnectTimeoutMs: 90000 },
    'OmnitronTerminal.open': ({ nodeId, cols, rows }) => {
      const session = { id: String(sessions.length + 1), nodeId, nodeName: 'Remote', host: 'remote.test',
        username: 'ops', fingerprint: 'SHA256:fixture', createdAt: new Date().toISOString(), state: 'open', cols, rows };
      sessions.push(session);
      return session;
    },
    'OmnitronTerminal.read': async ({ id }) => {
      await end.promise;
      return { session: { ...sessions.find(item => item.id === id), state: 'closed' },
        data: '', cursor: 0, droppedBytes: 0, hasMore: false };
    },
    'OmnitronTerminal.resize': null,
    'OmnitronTerminal.close': null,
    'OmnitronTerminal.write': ({ id, sequence, data }) => {
      writes.push([id, sequence, Buffer.from(data, 'base64').toString()]);
      return { nextSequence: sequence + 1 };
    },
  }, 'online', { role: 'admin' });
  await page.goto(url + '/terminal');
  const pane = id => page.getByTestId('terminal-pane').nth(id - 1);
  const input = id => pane(id).locator('textarea.xterm-helper-textarea');
  const tab = id => page.getByRole('tab', { name: 'Remote ' + id, exact: true });
  try {
    for (const id of [1, 2, 3]) {
      await page.getByRole('button', { name: 'New SSH tab' }).click();
      await expect(tab(id)).toHaveAttribute('aria-selected', 'true');
      await expect(input(id)).toBeFocused();
    }
    await page.getByRole('button', { name: 'Split view' }).click();
    await expect(pane(1)).toBeVisible();
    await expect(input(3)).toBeFocused();
    await page.keyboard.press('x');
    await expect.poll(() => writes).toEqual([['3', 0, 'x']]);

    await input(1).focus();
    await expect(tab(1)).toHaveAttribute('aria-selected', 'true');
    await expect(pane(2)).toBeHidden();
    await expect(pane(3)).toBeVisible();
    await page.keyboard.press('y');
    await expect.poll(() => writes).toHaveLength(2);

    await tab(3).click();
    await expect(input(3)).toBeFocused();
    await page.keyboard.press('z');
    await expect.poll(() => writes).toEqual([['3', 0, 'x'], ['1', 0, 'y'], ['3', 1, 'z']]);
  } finally {
    end.resolve();
  }
});

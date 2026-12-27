import { afterEach, describe, expect, it, vi } from 'vitest';
import { Netron } from '@omnitron-dev/titan/netron';
import { AuthenticationManager } from '@omnitron-dev/titan/netron/auth';
import { WebSocketTransport } from '@omnitron-dev/titan/netron/transport/websocket';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { WebSocketClient } from '../../netron-browser/src/client/ws-client.js';
import { ResearchCollaboration } from '../../prism/src/components/research-editor/collaboration.js';
import { createNetronResearchTransport } from '../../prism/src/components/research-editor/live-transport.js';
import { EventBusService } from '../../titan-events/src/event-bus.service.js';
import { EnhancedEventEmitter } from '../../eventemitter/src/index.js';
import { LIVE_EDIT_TASK, LumenService, LiveEditService, type LiveEditNotice, type LiveRangeEdit, type LumenAuthoringDatabase } from '../src/index.js';
import { admin, hash, openAuthoringDatabase, startReviewScheduler } from './authoring-fixture.js';
import { redisEndpoint } from './redis-fixture.js';
import type { LiveEditBus, LiveMentionResolver, LiveReviewerResolver } from '../src/index.js';

const docId = 'article.md';
const seed = 'Private draft';
const cursor = { docId, afterRevision: 1, afterHash: hash(seed) };
const edit: LiveRangeEdit = { docId, mode: 'range', from: 0, to: 0, patch: 'Update ',
  baseRevision: 1, baseHash: hash(seed), operationId: 'remote-1' };
const clients: WebSocketClient[] = [];
const servers: Netron[] = [];
const services: LumenService[] = [];
const cleanup: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const socket of clients.splice(0)) await socket.disconnect();
  for (const service of services.splice(0)) service.onDestroy();
  for (const server of servers.splice(0)) await server.stop();
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function room(cluster?: { peer?: { bus: LiveEditBus; filename: string }; workflow?: boolean | 'staged' | 'committee' }) {
  const corpusId = 'test-corpus';
  const bus = cluster && process.env.LUMEN_REDIS_SOCKET
    ? await redisEndpoint(corpusId, cleanup)
    : cluster?.peer?.bus ?? new EventBusService(new EnhancedEventEmitter());
  const { manager, filename } = await openAuthoringDatabase(cluster?.peer?.filename, !cluster?.peer);
  const roles = (name: string) => {
    if (!cluster?.workflow) return [];
    if (name === 'alice') return ['author', 'reviewer', 'science', 'copy'];
    if (name === 'bob') return ['reviewer', 'science', 'copy'];
    if (name === 'mia' || name === 'charlie' || name === 'lin') return ['reviewer', 'copy'];
    return ['publisher'];
  };
  const actor = (userId: string) => ({ userId, roles: ['staff', ...roles(userId)] });
  const resolveReviewers: LiveReviewerResolver = ({ userIds, query, limit }) =>
    ['alice', 'bob', 'mia', 'charlie', 'lin']
      .filter((name) => (userIds ? userIds.includes(name) : name.includes(query)))
      .slice(0, limit)
      .map(actor);
  const resolveMentionTargets: LiveMentionResolver = ({ author, userIds, query, limit }) =>
    ['alice', 'bob']
      .filter((name) => name !== author && (userIds ? userIds.includes(name) : name.includes(query)))
      .slice(0, limit)
      .map(actor);
  const options = {
    corpusId,
    bus,
    shareSelections: !!cluster,
    resolveMentionTargets,
    ...(cluster?.workflow && {
      workflow: {
        authorRoles: ['author'],
        reviewerRoles: ['reviewer'],
        publisherRoles: ['publisher'],
        publicRead: true,
        ...(cluster.workflow === 'committee'
          ? {
              templates: [
                {
                  id: 'solo',
                  label: 'Short report',
                  stages: [{ id: 'proof', label: 'Proofreading', roles: ['copy'] }],
                },
                {
                  id: 'panel',
                  label: 'Research paper',
                  stages: [
                    {
                      id: 'peer',
                      label: 'Peer review',
                      roles: ['copy'],
                      reviewers: 3,
                      quorum: 2,
                      dueInMs: 90000,
                      remindBeforeMs: 88000,
                    },
                  ],
                },
              ],
              reminderIntervalMs: 1000,
              allowDelegation: true,
              routeDesigner: { roles: ['author'], scheduling: true },
              resolveEscalations: ({ submittedBy }: { submittedBy: string }) => [actor(submittedBy)],
              resolveReviewers,
            }
          : cluster.workflow === 'staged'
            ? {
                stages: [
                  { id: 'peer', label: 'Scientific review', roles: ['science'] },
                  { id: 'copy', label: 'Copy editing', roles: ['copy'] },
                ],
                resolveReviewers,
              }
            : {
                resolveRecipients: ({ action }: { action: string }) => [
                  actor(action === 'submit' ? 'bob' : action === 'approve' ? 'pat' : 'alice'),
                ],
              }),
      },
    }),
  };
  const scheduler = cluster?.workflow === 'committee' ? await startReviewScheduler() : undefined;
  const live = new LiveEditService(options, manager, undefined, scheduler);
  if (scheduler) {
    cleanup.push(async () => { await scheduler.onDestroy(); });
    cleanup.push(() => live.onDestroy());
    await live.onInit();
  }
  if (!cluster?.peer) await live.applyEdit({ docId, patch: seed, baseRevision: 0, baseHash: hash('') },
    cluster?.workflow ? actor('alice') : admin);
  const revoked = new Set<string>();
  const expires = new Map<string, Date>();
  const logger = createNullLogger();
  const netron = new Netron(logger, { id: crypto.randomUUID() });
  servers.push(netron);
  netron.configureAuth(new AuthenticationManager(logger, {
    authenticate: () => { throw new Error('Login required'); },
    validateToken: token => {
      if (revoked.has(token)) throw new Error('Session ended');
      return { ...actor(token), permissions: token === 'reader' ? [] : ['lumen.documents.write'],
        token: { type: 'bearer' as const, expiresAt: expires.get(token) } };
    },
    tokenCache: { enabled: false },
  }));
  netron.registerTransport('ws', () => new WebSocketTransport());
  netron.registerTransportServer('ws', { name: 'ws', options: { host: '127.0.0.1', port: 0 } });
  await netron.start();
  const service = new LumenService({ liveEdit: options }, undefined, live, netron);
  services.push(service);
  await netron.peer.exposeService(service);
  const port = (netron.transportServers.get('ws') as { port: number }).port;
  const newSocket = (reconnect = false) => {
    const socket = new WebSocketClient({ url: 'ws://127.0.0.1:' + port, enableServiceDiscovery: true,
      reconnect, reconnectInterval: 30, maxReconnectAttempts: 3, timeout: 3000 });
    clients.push(socket);
    return socket;
  };
  const connect = async (user = 'editor', reconnect = false) => {
    const socket = newSocket(reconnect);
    const notices: LiveEditNotice[] = [];
    socket.on('task', (name, event) => { if (name === LIVE_EDIT_TASK) notices.push(event); });
    await socket.connect();
    expect(await socket.runTask('authenticate', { token: user })).toMatchObject({ success: true });
    const invoke = (method: string, input: unknown) => socket.invoke('Lumen', method, [input]);
    return {
      socket, notices, invoke,
      subscribe: (subscriptionId: string) => invoke('subscribeLiveEdits', { docId, subscriptionId }),
      unsubscribe: (subscriptionId: string) => invoke('unsubscribeLiveEdits', { subscriptionId }),
    };
  };
  return { netron, port, live, connect, revoked, expires, options, filename, bus, newSocket, service };
}

async function reviewTabs(primary: number, peer: number, corpusId: string) {
  const { launchResearchBrowser, mount } = await import('../../prism/tests/fixtures/research-editor-browser.js');
  const browser = await launchResearchBrowser(primary);
  const errors: string[] = [];
  try {
    const context = await browser.newContext({ colorScheme: 'dark' });
    context.setDefaultTimeout(6500);
    const tab = async (userId: string, port: number, device = context) => {
      const page = await device.newPage();
      page.on('pageerror', e => errors.push(e.message));
      await page.goto('http://127.0.0.1:' + primary + '/');
      await mount(page, { docId, userId, port, corpusId, routeNotifications:true });
      await page.getByText('Live · Revision 1 · Saved').waitFor();
      return page;
    };
    const alice = await tab('alice', primary), bob = await tab('bob', peer);
    await bob.setViewportSize({ width: 360, height: 720 });
    const button = (page: typeof alice, name: string) => page.getByRole('button', { name, exact: true });
    const click = (page: typeof alice, name: string) => button(page, name).click();
    return { alice, bob, button, click, browser, errors, tab };
  } catch (error) {
    await browser.close();
    throw error;
  }
}

describe('Lumen push over native Netron WebSocket', () => {
  it.runIf(process.env.PRISM_CHROMIUM_PATH)(
    'compares submission cohorts and opens the matching review across hosts',
    async () => {
      const a = await room({ workflow: 'committee' });
      const author = { userId: 'alice', roles: ['staff', 'author'] };
      const reviewer = { userId: 'bob', roles: ['staff', 'reviewer', 'science', 'copy'] };
      const times = vi.spyOn(Date, 'now');
      try {
        const days = [1, 2, 1, 2, 0, 3, 1, 2, 1, 3, 2, 4, 3, 2];
        for (const [index, count] of days.entries())
          for (let i = 0; i < count; i++) {
            const day = index + 1,
              article = 'study-' + String(day).padStart(2, '0') + '-' + (i + 1) + '.md';
            const at = new Date(2024, 0, day, 12, i).getTime();
            times.mockReturnValue(at);
            const document = { docId: article };
            expect(
              await a.live.applyEdit({ ...document, patch: seed, baseRevision: 0, baseHash: hash('') }, author)
            ).toMatchObject({ success: true });
            const policy = await a.live.getLiveWorkflow(document, author);
            const base = { ...document, baseRevision: 1, baseHash: hash(seed) };
            expect(
              await a.live.writeLiveWorkflow(
                {
                  ...base,
                  action: 'submit',
                  operationId: 'submit-' + day + '-' + i,
                  reviewPolicy: policy!.reviewPolicy!,
                  version: 0,
                  templateId: 'solo',
                  reviewerIds: ['bob'],
                },
                author
              )
            ).toMatchObject({ success: true });
            if (i === 0 && day > 10) continue;
            times.mockReturnValue(at + (day > 7 ? 1 : 3) * 3600000);
            expect(
              await a.live.writeLiveWorkflow(
                {
                  ...base,
                  action: (i + day) % 4 ? 'approve' : 'requestChanges',
                  note: 'Review complete',
                  operationId: 'vote-' + day + '-' + i,
                  version: 1,
                },
                reviewer
              )
            ).toMatchObject({ success: true });
          }
      } finally {
        times.mockRestore();
      }
      const b = await room({ workflow: 'committee', peer: a });
      const { browser, tab, click, errors } = await reviewTabs(a.port, b.port, a.options.corpusId);
      try {
        const pat = await tab('pat', b.port);
        await pat.setViewportSize({ width: 320, height: 760 });
        await click(pat, 'Review & publication');
        await click(pat, 'Review analytics');
        await click(pat, 'All documents');
        const dashboard = pat.getByRole('region', { name: 'All documents' });
        await dashboard.getByText(/27 of 28 documents submitted/).waitFor();
        await click(pat, 'Filter report');
        await dashboard.getByLabel('Submitted from', { exact: true }).fill('2024-01-08');
        await dashboard.getByLabel('Through', { exact: true }).fill('2024-01-14');
        await dashboard.getByLabel('Compare periods').check();
        expect(await dashboard.getByLabel('Compare from', { exact: true }).inputValue()).toBe('2024-01-01');
        expect(await dashboard.getByLabel('Compare through', { exact: true }).inputValue()).toBe('2024-01-07');
        await click(pat, 'Apply filters');
        await dashboard.getByText(/17 of 28 documents submitted/).waitFor();
        const table = dashboard.getByRole('table', { name: 'Period comparison' });
        const totals = table.getByRole('row', { name: /Submitted/ });
        expect(await totals.getByRole('cell').allTextContents()).toEqual(['17', '10', '+7']);
        expect(await dashboard.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
        const chart = dashboard.getByRole('group', { name: 'Comparison · Submitted' });
        expect(await chart.getByRole('button').count()).toBe(7);
        await chart.getByRole('button').nth(5).press('Enter');
        const matches = dashboard.getByRole('region', { name: 'Matching documents' });
        await matches.getByText('study-06-1.md', { exact: true }).waitFor();
        expect(await matches.getByRole('button', { name: /Open review for/ }).count()).toBe(3);
        expect(await dashboard.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
        await click(pat, 'View documents · Selected');
        await matches.getByText('1–5 of 17', { exact: false }).waitFor();
        await click(pat, 'More documents');
        await matches.getByText('6–10 of 17', { exact: false }).waitFor();
        await click(pat, 'Previous documents');
        await matches.getByText('1–5 of 17', { exact: false }).waitFor();
        await dashboard.getByRole('combobox', { name: 'Measure', exact: true }).selectOption('active');
        await matches.getByText('1–4 of 4', { exact: false }).waitFor();
        await a.live.writeLiveWorkflow(
          {
            docId: 'study-11-1.md',
            action: 'withdraw',
            operationId: 'withdraw-11',
            baseRevision: 1,
            baseHash: hash(seed),
            version: 1,
          },
          author
        );
        await matches.getByText('1–3 of 3', { exact: false }).waitFor();
        expect(await matches.getByText('study-11-1.md').count()).toBe(0);
        const [download] = await Promise.all([pat.waitForEvent('download'), click(pat, 'Export JSON')]);
        const chunks: Buffer[] = [];
        for await (const chunk of await download.createReadStream()) chunks.push(chunk);
        const body = Buffer.concat(chunks).toString();
        expect(body).not.toMatch(/study-|details|headRevision/);
        expect(JSON.parse(body)).toMatchObject({ totals: { rounds: 17, active: 3 }, comparison: { rounds: 10 } });
        expect(JSON.parse(body).comparisonTrend[5].rounds).toBe(3);
        await click(pat, 'Open review for study-12-1.md');
        await pat.getByRole('dialog').getByText('Short report', { exact: true }).first().waitFor();
        expect(await dashboard.count()).toBe(0);
        expect(errors).toEqual([]);
      } finally {
        await browser.close();
      }
    },
    60000
  );

  it.runIf(process.env.PRISM_CHROMIUM_PATH)(
    'previews the selected branch, balances assignments and refreshes review analytics across hosts',
    async () => {
      const a = await room({ workflow: 'committee' });
      const b = await room({ workflow: 'committee', peer: a });
      const { alice, browser, click, tab, errors } = await reviewTabs(a.port, b.port, a.options.corpusId);
      try {
        const author = { userId: 'alice', roles: ['staff', 'author'] };
        const busy = { docId: 'another.md' };
        const current = (await a.live.getLiveWorkflow(busy, author, seed))!;
        const receipt = await a.live.writeLiveWorkflow(
          {
            ...busy,
            version: 0,
            action: 'submit',
            operationId: 'reserve-bob',
            baseRevision: 0,
            baseHash: hash(seed),
            reviewPolicy: current.reviewPolicy!,
            templateId: 'solo',
            reviewerIds: ['bob'],
          },
          author,
          seed
        );
        expect(receipt.success).toBe(true);
        const charlie = await tab('charlie', b.port);
        await alice.setViewportSize({ width: 1200, height: 880 });
        await click(alice, 'Review & publication');
        await click(alice, 'Design review route');
        await alice.getByLabel('Template name').fill('Scientific article');
        await alice.getByLabel('Stage name').fill('Mathematical review');
        await click(alice, '+ Choose a path by document content');
        await click(alice, 'Otherwise (1)');
        await alice.getByLabel('Stage name').fill('Data review');
        await click(alice, '+ Split this path');
        await alice
          .getByRole('group', { name: 'Condition 2', exact: true })
          .getByRole('button', { name: 'Otherwise (1)' })
          .click();
        await alice.getByLabel('Stage name').fill('Editorial review');
        await alice.getByLabel('Set a deadline').check();
        await alice.getByLabel('Time to review', { exact: true }).fill('2');
        const panel = alice.getByRole('dialog');
        await alice.setViewportSize({ width: 320, height: 740 });
        expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        await click(alice, 'Save template');
        await alice.getByText(/^Template saved/).waitFor();
        await alice.getByText('Formulas 0 < 1 · Otherwise → Tables 0 < 1 · Otherwise', { exact: true }).waitFor();
        await click(alice, 'Submit for review');
        await click(alice, 'Auto-assign reviewers');
        const picked = alice.getByRole('combobox', { name: 'Reviewer for Editorial review', exact: true });
        await expect.poll(() => picked.inputValue()).toBe('charlie');
        expect(await alice.getByRole('combobox', { name: /Mathematical review/ }).count()).toBe(0);
        await click(alice, 'Confirm');
        await alice.getByText('Decision recorded.').waitFor();
        await click(alice, 'Review analytics');
        await alice.getByText(/1 vote outstanding/).waitFor();
        expect(await alice.getByRole('button', { name: 'All documents' }).count()).toBe(0);
        const pat = await tab('pat', b.port);
        await pat.setViewportSize({ width: 320, height: 740 });
        await click(pat, 'Review & publication');
        await click(pat, 'Review analytics');
        await click(pat, 'All documents');
        await pat.getByText(/2 of 2 documents submitted/).waitFor();
        await pat.getByText('2 votes outstanding', { exact: true }).waitFor();
        await click(charlie, 'Review & publication');
        await click(charlie, 'Approve revision');
        await click(charlie, 'Confirm');
        await charlie.getByText('Decision recorded.').waitFor();
        await alice.getByText(/Revision 1 · #1 · Approved/).waitFor();
        await pat.getByText('1 vote outstanding', { exact: true }).waitFor();
        const overview = pat.getByRole('dialog');
        expect(await overview.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        await overview.getByText('Live updates', { exact: true }).waitFor();
        // No tab has opened the second document. Its author acts on the other host.
        const withdrawn = await a.live.writeLiveWorkflow(
          {
            ...busy,
            action: 'withdraw',
            version: 1,
            baseRevision: 0,
            baseHash: hash(seed),
            operationId: 'withdraw-busy',
          },
          author,
          seed
        );
        expect(withdrawn.success).toBe(true);
        await overview.getByText(/Withdrawn 1/).waitFor();
        await click(pat, 'Filter report');
        const route = overview.getByRole('combobox', { name: 'Approval route', exact: true });
        await route.selectOption('solo');
        const from = overview.getByLabel('Submitted from', { exact: true });
        const through = overview.getByLabel('Through', { exact: true });
        await from.fill('2000-01-01');
        await through.fill('1999-01-01');
        expect(await overview.getByRole('button', { name: 'Apply filters' }).isDisabled()).toBe(true);
        await through.fill('2099-12-31');
        await click(pat, 'Apply filters');
        await overview.getByText(/1 of 2 documents submitted/).waitFor();
        const report = overview.getByRole('region', { name: 'All documents' });
        expect(await report.getByText('Editorial review', { exact: true }).count()).toBe(0);
        await report.getByText(/Withdrawn 1/).waitFor();
        expect(await report.getByText('Proofreading', { exact: true }).count()).toBe(0);
        expect(await overview.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        for (const format of ['JSON', 'CSV']) {
          const [download] = await Promise.all([pat.waitForEvent('download'), click(pat, 'Export ' + format)]);
          expect(download.suggestedFilename()).toMatch(new RegExp('\\.' + format.toLowerCase() + '$'));
          const chunks: Buffer[] = [];
          for await (const chunk of await download.createReadStream()) chunks.push(chunk);
          const file = Buffer.concat(chunks).toString();
          expect(file).not.toMatch(/Scientific article|article\.md|another\.md|Editorial review/);
          if (format === 'JSON')
            expect(JSON.parse(file)).toMatchObject({
              filter: { templateId: 'solo', from: expect.any(Number), until: expect.any(Number) },
              routeLabel: 'Short report',
              totals: { withdrawn: 1, rounds: 1, reviewedDocuments: 1 },
            });
          else expect(file).toContain('"total",,"withdrawn",1');
        }
        await click(pat, 'Filter report');
        await through.fill('2000-01-01');
        await click(pat, 'Apply filters');
        await overview.getByText('No submissions match these filters.').waitFor();
        await click(pat, 'Clear filters');
        await overview.getByText(/2 of 2 documents submitted/).waitFor();
        await a.live.revokeLiveEdits({ userId: 'pat', docId: busy.docId });
        await overview.getByText('Access to the report was withdrawn.').waitFor();
        expect(await overview.getByText(/2 of 2 documents submitted/).count()).toBe(0);
        expect(await overview.getByRole('button', { name: 'Export CSV' }).count()).toBe(0);
        await click(pat, 'This document');
        await pat.getByText(/Revision 1 · #1 · Approved/).waitFor();
        expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        expect(errors).toEqual([]);
      } finally {
        await browser.close();
      }
    },
    60000
  );

  it.runIf(process.env.PRISM_CHROMIUM_PATH)(
    'designs a route, delegates a seat and escalates outstanding reviews on two Netron hosts',
    async () => {
      const a = await room({ workflow: 'committee' });
      const b = await room({ workflow: 'committee', peer: a });
      const { alice, bob, click, browser, button, errors, tab } = await reviewTabs(a.port, b.port, a.options.corpusId);
      const open = (page: typeof alice) => click(page, 'Review & publication');
      const pick = async (page: typeof alice, label: string, user: string) => {
        const combo = page.getByRole('combobox', { name: 'Reviewer for ' + label, exact: true });
        await combo.fill(user);
        await page.getByRole('option', { name: user, exact: true }).waitFor();
        await combo.press('Enter');
        await expect.poll(() => combo.inputValue()).toBe(user);
      };
      try {
        const mia = await tab('mia', a.port);
        const charlie = await tab('charlie', b.port);
        const other = await b.connect('alice');
        const appendix = 'appendix.md';
        await b.live.applyEdit(
          { docId: appendix, patch: '# Appendix', baseRevision: 0, baseHash: hash('') },
          { userId: 'alice', roles: ['staff', 'author'] }
        );
        await other.invoke('subscribeLiveEdits', { docId: appendix, subscriptionId: 'second-article' });
        await open(alice);
        await click(alice, 'Design review route');
        await alice.getByLabel('Template name').fill('Editorial board');
        await alice.getByLabel('Stage name').fill('Release');
        await click(alice, 'Add stage');
        await alice.getByLabel('Stage name').fill('Panel');
        await click(alice, 'Move stage up');
        await alice.getByRole('combobox', { name: 'Reviewers', exact: true }).selectOption('2');
        await alice.getByLabel('Set a deadline').check();
        await alice.getByRole('combobox', { name: 'Time to review unit' }).selectOption('1000');
        await alice.getByRole('spinbutton', { name: 'Time to review' }).fill('5');
        await alice.getByLabel('Escalate overdue reviews').check();
        await alice.setViewportSize({ width: 320, height: 700 });
        const designer = alice.getByRole('dialog');
        expect(await designer.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        await click(alice, 'Save template');
        await alice.getByText(/^Template saved/).waitFor();
        await alice.getByText('Editorial board', { exact: true }).waitFor();
        await vi.waitFor(
          () => expect(other.notices).toContainEqual({ subscriptionId: 'second-article', type: 'workflow' }),
          { timeout: 5000 }
        );
        expect(await other.invoke('getLiveWorkflow', { docId: appendix })).toMatchObject({
          templates: [{ id: 'solo' }, { id: 'panel' }, { label: 'Editorial board' }],
        });
        await click(alice, 'Submit for review');
        await pick(alice, 'Panel · 1 of 2', 'bob');
        await pick(alice, 'Panel · 2 of 2', 'mia');
        await pick(alice, 'Release', 'lin');
        await click(alice, 'Confirm');
        await alice.getByText('Decision recorded.').waitFor();
        await click(alice, 'Close review & publication');
        await open(bob);
        expect(await button(bob, 'Design review route').count()).toBe(0);
        await click(bob, 'Delegate my review');
        await pick(bob, 'Panel', 'charlie');
        expect(await button(bob, 'Confirm').isDisabled()).toBe(true);
        await bob.getByLabel('Reason for delegation').fill('Independent assessment requested');
        await click(bob, 'Confirm');
        await bob.getByText('Decision recorded.').waitFor();
        expect(await button(bob, 'Approve revision').count()).toBe(0);
        await open(charlie);
        await charlie.getByText('Independent assessment requested').waitFor();
        expect(await button(charlie, 'Delegate my review').count()).toBe(0);
        await click(charlie, 'Approve revision');
        await click(charlie, 'Confirm');
        await charlie.getByText('Decision recorded.').waitFor();
        await click(alice, 'Notifications');
        await alice.getByText('Overdue review · Panel').waitFor({ timeout: 15000 });
        await alice
          .getByText(/1 approval needed/)
          .first()
          .waitFor();
        await open(mia);
        await click(mia, 'Approve revision');
        await click(mia, 'Confirm');
        await mia.getByText('Decision recorded.').waitFor();
        await alice.getByText('Past review escalation').waitFor();
        const page = (await (await a.connect('alice')).invoke('listLiveInbox', {})) as {
          items: { escalation?: true; stageLabel?: string }[];
        };
        const items = page.items.filter((item) => item.escalation);
        expect(items).toHaveLength(1);
        expect(items[0]).not.toHaveProperty('stageLabel');
      } finally {
        await browser.close();
      }
      expect(errors).toEqual([]);
    },
    60000
  );

  it.runIf(process.env.PRISM_CHROMIUM_PATH)(
    'selects a review template, sends one automatic reminder and closes a parallel quorum on two servers',
    async () => {
      const a = await room({ workflow: 'committee' }),
        b = await room({ workflow: 'committee', peer: a });
      const { alice, bob, click, browser, button, errors, tab } = await reviewTabs(a.port, b.port, a.options.corpusId);
      try {
        const mia = await tab('mia', a.port);
        const charlie = await tab('charlie', b.port);
        const pat = await tab('pat', a.port);
        const open = (page: typeof alice) => click(page, 'Review & publication');
        const pick = async (name: string, reviewer: string) => {
          const input = alice.getByRole('combobox', { name: 'Reviewer for ' + name, exact: true });
          await input.fill(reviewer);
          await alice.getByRole('option', { name: reviewer, exact: true }).waitFor();
          await input.press('Enter');
          await expect.poll(() => input.inputValue()).toBe(reviewer);
        };
        await alice.setViewportSize({ width: 320, height: 660 });
        await open(alice);
        await click(alice, 'Submit for review');
        await pick('Proofreading', 'bob');
        await alice.getByRole('combobox', { name: 'Review template' }).selectOption('panel');
        await alice.getByText('2 of 3 approvals required').waitFor();
        expect(await button(alice, 'Confirm').isDisabled()).toBe(true);
        await pick('Peer review · 1 of 3', 'bob');
        await pick('Peer review · 2 of 3', 'mia');
        await pick('Peer review · 3 of 3', 'charlie');
        const finalSlot = alice.getByRole('combobox', { name: 'Reviewer for Peer review · 3 of 3' });
        const bounds = await finalSlot.boundingBox();
        const controls = await button(alice, 'Confirm').boundingBox();
        expect(bounds && controls && bounds.y + bounds.height < controls.y).toBe(true);
        expect(await alice.getByRole('dialog').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        await click(alice, 'Confirm');
        await alice.getByText('Decision recorded.').waitFor();
        await alice.getByText('0 of 2 approvals', { exact: true }).first().waitFor();
        await click(charlie, 'Notifications');
        await charlie.getByText('Review reminder · Peer review').waitFor({ timeout: 15000 });
        await charlie.getByText(/^Due /).first().waitFor();
        await click(charlie, 'Close notifications');
        await Promise.all([open(bob), open(mia), open(charlie)]);
        await Promise.all([click(bob, 'Approve revision'), click(mia, 'Approve revision')]);
        await click(bob, 'Confirm');
        await bob.getByText('Decision recorded.').waitFor();
        await mia.getByText('1 of 2 approvals', { exact: true }).first().waitFor();
        await alice.getByText('1 of 2 approvals', { exact: true }).first().waitFor();
        const mailbox = await b.connect('charlie');
        const pending = (await mailbox.invoke('listLiveInbox', {})) as {
          items: { reminder?: true; stageLabel?: string; dueAt?: number }[];
        };
        expect(pending.items).toHaveLength(2);
        expect(pending.items[0]?.dueAt).toEqual(expect.any(Number));
        expect(pending.items.every((i) => i.stageLabel === 'Peer review' && i.dueAt === pending.items[0]?.dueAt)).toBe(
          true
        );
        await expect.poll(() => button(mia, 'Confirm').isEnabled()).toBe(true);
        await click(mia, 'Confirm');
        await mia.getByText('Decision recorded.').waitFor();
        await charlie.getByText('No vote required', { exact: true }).first().waitFor();
        expect(await button(charlie, 'Approve revision').count()).toBe(0);
        const page = (await mailbox.invoke('listLiveInbox', {})) as {
          items: { reminder?: true; stageLabel?: string }[];
        };
        expect(page.items).toHaveLength(2);
        expect(page.items.filter((n) => n.reminder)).toHaveLength(1);
        expect(page.items.every((n) => !n.stageLabel)).toBe(true);
        await open(pat);
        await click(pat, 'Publish revision');
        await click(pat, 'Confirm');
        await pat.getByText('Decision recorded.').waitFor();
        expect(await (await a.connect('reader')).invoke('getPublishedDocument', docId)).toMatchObject({
          revision: 1,
          content: seed,
        });
      } finally {
        await browser.close();
      }
      expect(errors).toEqual([]);
    },
    60000
  );

  it.runIf(process.env.PRISM_CHROMIUM_PATH)(
    'assigns reviewers in order and syncs the last read receipt across devices without refreshing',
    async () => {
      const a = await room({ workflow: 'staged' }),
        b = await room({ workflow: 'staged', peer: a });
      const { alice, bob, browser, errors, tab, button, click } = await reviewTabs(a.port, b.port, a.options.corpusId);
      try {
        const device = await browser.newContext({ colorScheme: 'light' });
        device.setDefaultTimeout(6500);
        const second = await tab('bob', a.port, device);
        const mia = await tab('mia', b.port),
          pat = await tab('pat', a.port);
        const open = (page: typeof alice) => click(page, 'Review & publication');
        const close = (page: typeof alice) => click(page, 'Close review & publication');
        const confirm = async (page: typeof alice) => {
          await click(page, 'Confirm');
          await page.getByText('Decision recorded.').waitFor();
          await close(page);
        };
        const assign = async (stage: string, reviewer: string) => {
          const input = alice.getByRole('combobox', { name: 'Reviewer for ' + stage });
          await input.fill(reviewer.slice(0, 2));
          await alice.getByRole('option', { name: reviewer, exact: true }).waitFor();
          await input.press('Enter');
          await expect.poll(() => input.inputValue()).toBe(reviewer);
        };
        const count = (page: typeof alice, n: 0 | 1) =>
          page
            .getByText(n === 1 ? '1 unread notification' : '0 unread notifications', { exact: true })
            .waitFor({ state: 'attached' });
        await alice.setViewportSize({ width: 320, height: 620 });
        await open(alice);
        await click(alice, 'Submit for review');
        await assign('Scientific review', 'bob');
        expect(await button(alice, 'Confirm').isDisabled()).toBe(true);
        await assign('Copy editing', 'mia');
        expect(await alice.getByRole('dialog').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        await confirm(alice);
        const bobClient = await b.connect('bob');
        expect(await bobClient.invoke('listLiveInbox', { unreadOnly: true })).toMatchObject({
          items: [{ docId, kind: 'workflow', stageLabel: 'Scientific review', action: 'submit', read: false }],
        });
        await count(bob, 1);
        await count(second, 1);
        await click(second, 'Notifications');
        await second.getByText('Your review · Scientific review').waitFor();
        await click(bob, 'Notifications');
        await click(bob, 'Mark all as read');
        await count(second, 0);
        await second.getByText('No notifications here.').waitFor();
        await second.getByText('All', { exact: true }).click();
        await second.getByText('Your review · Scientific review').waitFor();
        await click(bob, 'Close notifications');
        await open(mia);
        expect(await button(mia, 'Approve revision').count()).toBe(0);
        await close(mia);
        await open(bob);
        await click(bob, 'Approve revision');
        await confirm(bob);
        await second.getByText('alice requested a review').waitFor();
        expect(await second.getByText('Your review · Scientific review').count()).toBe(0);
        await count(mia, 1);
        await open(pat);
        expect(await button(pat, 'Publish revision').count()).toBe(0);
        await close(pat);
        await open(mia);
        await click(mia, 'Approve revision');
        await open(alice);
        expect(await button(alice, 'Reassign Scientific review').count()).toBe(0);
        await click(alice, 'Reassign Copy editing');
        await assign('Copy editing', 'charlie');
        await confirm(alice);
        await mia
          .getByText('The reviewed revision changed. Close this action and check the current version.')
          .waitFor();
        expect(await button(mia, 'Confirm').isDisabled()).toBe(true);
        const charlie = await tab('charlie', b.port);
        await count(charlie, 1);
        await click(charlie, 'Notifications');
        await charlie.getByText('Your review · Copy editing').waitFor();
        await click(charlie, 'View approval history');
        await click(charlie, 'Approve revision');
        await confirm(charlie);
        await open(pat);
        await click(pat, 'Publish revision');
        await confirm(pat);
        expect(await (await a.connect('reader')).invoke('getPublishedDocument', docId)).toMatchObject({
          revision: 1,
          content: seed,
        });
      } finally {
        await browser.close();
      }
      expect(errors).toEqual([]);
    },
    60000
  );

  it.runIf(process.env.PRISM_CHROMIUM_PATH)('publishes only an independently approved draft across three visual editors', async () => {
    const { field, insert } = await import('../../prism/tests/fixtures/research-editor-browser.js');
    const a = await room({workflow:true}), b = await room({peer:a, workflow:true});
    const { alice, bob, button, click, browser, errors, tab } = await reviewTabs(a.port, b.port, a.options.corpusId);
    try {
      const pat = await tab('pat', a.port);
      const published = (await a.connect('reader')).invoke;
      const open = (page: typeof alice) => click(page, 'Review & publication');
      const close = (page: typeof alice) => click(page, 'Close review & publication');
      const finish = async (page: typeof alice) => {
        await click(page, 'Confirm');
        await page.getByText('Decision recorded.').waitFor();
        await close(page);
      };
      const editable = (page: typeof alice, value: boolean) =>
        expect.poll(() => field(page).getAttribute('contenteditable')).toBe(String(value));
      await editable(alice, true);
      await editable(bob, false);
      await editable(pat, false);
      await open(alice);
      await click(alice, 'Submit for review');
      await finish(alice);
      await editable(alice, false);
      await open(alice);
      await button(alice, 'Withdraw submission').waitFor();
      expect(await button(alice, 'Approve revision').count()).toBe(0);
      await close(alice);
      await bob.getByText('1 unread notification',{exact:true}).waitFor({state:'attached'});
      await click(bob, 'Notifications');
      await click(bob, 'View approval history');
      await click(bob, 'Request changes');
      expect(await button(bob, 'Confirm').isDisabled()).toBe(true);
      await bob.getByRole('textbox', {name:'Changes required'}).fill('Clarify the result');
      expect(await bob.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
      await finish(bob);
      await editable(alice, true);
      await insert(alice, 'end', ' revised');
      await alice.getByText('Live · Revision 2 · Saved').waitFor();
      await open(alice);
      await alice.getByText('Clarify the result').waitFor();
      await click(alice, 'Submit for review');
      await finish(alice);
      await open(bob);
      await click(bob, 'Approve revision');
      await finish(bob);
      expect(await published('getPublishedDocument', docId)).toBeNull();
      await open(pat);
      await click(pat, 'Publish revision');
      await finish(pat);
      await editable(alice, true);
      await insert(alice, 'end', ' hidden');
      await alice.getByText('Live · Revision 3 · Saved').waitFor();
      await expect.poll(()=>field(bob).textContent()).toBe(seed + ' revised hidden');
      expect(await published('getPublishedDocument', docId)).toMatchObject({revision:2,content:seed + ' revised'});
      await open(alice);
      await click(alice,'View published copy');
      await alice.getByRole('dialog').getByText(seed + ' revised',{exact:true}).waitFor();
      await close(alice);
      await click(alice, 'Notifications');
      await click(alice, 'Mark all as read');
      await alice.getByText('0 unread notifications',{exact:true}).waitFor({state:'attached'});
      await click(alice, 'Close notifications');
      const chapter = 'chapter.md';
      const author = (await a.connect('alice')).invoke;
      const source = 'A second chapter';
      expect(await a.live.applyEdit({docId:chapter,baseHash:hash(''),baseRevision:0,patch:source},
        {userId:'alice',roles:['staff','author','reviewer']}))
        .toMatchObject({success:true});
      expect(await author('writeLiveWorkflow', {docId:chapter,baseRevision:1,baseHash:hash(source),
        action:'submit',version:0,operationId:'submit-chapter',note:'Review the new chapter'}))
        .toMatchObject({success:true});
      await click(bob,'Notifications');
      const notice=bob.getByText(chapter+' · Revision 1',{exact:true});
      await notice.waitFor();
      await bob.getByRole('listitem').filter({has:notice}).getByRole('button',{name:'View approval history'}).click();
      await bob.getByRole('dialog').getByText('Review the new chapter').waitFor();
      await close(bob);
      await expect.poll(()=>field(bob).textContent()).toBe(source);
    } finally { await browser.close(); }
    expect(errors).toEqual([]);
  }, 60000);

  it.runIf(process.env.PRISM_CHROMIUM_PATH)('reviews changes and opens addressed replies between two visual editors on independent instances', async () => {
    const { field } = await import('../../prism/tests/fixtures/research-editor-browser.js');
    const a = await room({}), b = await room({ peer: a });
    const { alice, bob, button, click, browser, errors } = await reviewTabs(a.port, b.port, a.options.corpusId);
    try {
      const select = async (length:number) => {
        await field(alice).locator('p').first().evaluate((p,len)=>{
          (p.closest('[contenteditable]') as HTMLElement).focus();
          window.getSelection()!.setBaseAndExtent(p.firstChild!,len,p.firstChild!,0);
        },length);
      };
      await click(bob,'Review');
      await bob.getByText('No suggestions in this view.').waitFor();
      await select(7);
      await click(alice,'Review');
      await click(alice,'Suggest edit');
      const proposed = alice.getByRole('textbox',{name:'Proposed text'});
      expect(await proposed.inputValue()).toBe('Private');
      await proposed.fill('Public');
      await click(alice,'Propose change');
      await bob.locator('ins').filter({hasText:'Public'}).waitFor();
      expect(await field(bob).locator('[data-suggestion]').textContent()).toBe('Private');
      expect(await field(alice).textContent()).toBe(seed);
      expect((await a.live.getHistory(docId,admin,{limit:1}))[0]?.revision).toBe(1);
      await click(bob,'Accept');
      await alice.getByText('Live · Revision 2 · Saved').waitFor();
      await bob.getByText('Live · Revision 2 · Saved').waitFor();
      await expect.poll(()=>field(alice).textContent()).toBe('Public draft');
      await select(6);
      await button(alice,'Suggest edit').waitFor();
      await alice.getByText('Public',{exact:true}).waitFor();
      await alice.keyboard.insertText('X');
      await proposed.waitFor();
      expect(await proposed.inputValue()).toBe('X');
      await proposed.fill('');
      await click(alice,'Delete selection');
      await click(bob,'Reject');
      await click(alice,'Rejected');
      await alice.getByText('Reviewed by bob').waitFor();
      expect(await field(bob).textContent()).toBe('Public draft');
      await click(alice,'Accepted');
      await alice.locator('ins').filter({hasText:'Public'}).waitFor();
      await click(alice,'Close review');
      await click(bob,'Close review');
      await select(6);
      await click(alice,'Comments');
      const comment = alice.getByRole('textbox',{name:'Comment on selection'});
      await comment.fill('Check 😀 @bo');
      await alice.getByRole('option',{name:'@bob'}).waitFor();
      await comment.press('Enter');
      expect(await comment.inputValue()).toBe('Check 😀 @bob ');
      await click(alice,'Post comment');
      await bob.getByText('1 unread notification',{exact:true}).waitFor({state:'attached'});
      await click(bob,'Notifications');
      await bob.getByText('alice mentioned you').waitFor();
      await click(bob,'Open discussion');
      await bob.locator('mark').filter({hasText:'@bob'}).waitFor();
      await bob.getByRole('textbox',{name:'Reply to thread'}).fill('Yes, I reviewed it');
      await click(bob,'Post reply');
      await alice.getByText('1 unread notification',{exact:true}).waitFor({state:'attached'});
      await click(alice,'Notifications');
      await alice.getByText('bob replied').waitFor();
      await click(alice,'Open discussion');
      await alice.locator('[data-message="2"]').filter({hasText:'Yes, I reviewed it'}).waitFor();
      await click(alice,'Notifications');
      await click(alice,'Unread');
      await alice.getByText('No notifications here.').waitFor();
      expect(await bob.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
      expect((await a.live.getHistory(docId,admin,{limit:1}))[0]?.revision).toBe(2);
      a.revoked.add('alice');
      await a.live.revokeLiveEdits({userId:'alice',docId});
      await alice.getByText('Access to this document has ended.').waitFor();
      expect(await alice.getByRole('dialog').count()).toBe(0);
    } finally {await browser.close();}
    expect(errors).toEqual([]);
  },60000);

  it.runIf(process.env.PRISM_CHROMIUM_PATH)('discusses an exact passage across Netron instances, preserving a detached quote through reattachment', async () => {
    const { field, insert } = await import('../../prism/tests/fixtures/research-editor-browser.js');
    const a = await room({}), b = await room({ peer: a });
    const { alice, bob, click, browser, errors } = await reviewTabs(a.port, b.port, a.options.corpusId);
    try {
      await click(bob,'Comments');
      await bob.getByText('No open comments').waitFor();
      await field(alice).locator('p').first().evaluate(p=>{
        (p.closest('[contenteditable]') as HTMLElement).focus();
        window.getSelection()!.setBaseAndExtent(p.firstChild!,7,p.firstChild!,0);
      });
      await click(alice,'Comments');
      await alice.getByRole('textbox',{name:'Comment on selection'}).fill('Check the definition');
      await click(alice,'Post comment');
      await bob.getByText('Check the definition').waitFor();
      await click(bob,'Read discussion');
      await bob.getByRole('textbox',{name:'Reply to thread'}).fill('Agreed <b>literal</b>');
      await click(bob,'Post reply');
      await alice.getByText('Agreed <b>literal</b>',{exact:true}).waitFor();
      expect(await bob.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
      expect((await a.live.getHistory(docId,admin,{limit:1}))[0]?.revision).toBe(1);
      await insert(bob,'start','Private 😀 ');
      await alice.getByText('Live · Revision 2 · Saved').waitFor();
      expect((await a.live.readLiveEdits(cursor,admin))?.changes[0]).toMatchObject({from:0,to:0,patch:'Private 😀 '});
      await click(alice,'Show passage');
      await expect.poll(()=>field(alice).evaluate(root=>{
        const range=window.getSelection()!.getRangeAt(0);
        const prefix=document.createRange();
        prefix.selectNodeContents(root);
        prefix.setEnd(range.startContainer,range.startOffset);
        return [prefix.toString(),range.toString()];
      })).toEqual(['Private 😀 ','Private']);
      await alice.keyboard.insertText('Updated');
      await bob.getByText('Live · Revision 3 · Saved').waitFor();
      await bob.getByText('Original passage changed or removed').waitFor();
      expect(await field(bob).textContent()).toBe('Private 😀 Updated draft');
      expect(await field(bob).locator('[data-discussion]').count()).toBe(0);
      await click(bob,'Edit source');
      await bob.getByRole('textbox',{name:'Markdown source'}).evaluate(el=>{
        const textarea=el as HTMLTextAreaElement;
        textarea.focus();
        textarea.setSelectionRange(11,18);
      });
      await click(bob,'Reattach to selection');
      await alice.locator('blockquote').filter({hasText:'Updated'}).waitFor();
      await click(alice,'Resolve thread');
      await bob.getByRole('button',{name:'Reopen thread'}).waitFor();
      await click(bob,'Reopen thread');
      await alice.getByText('Check the definition').waitFor();
      await click(alice,'1 reply');
      await alice.getByText('Agreed <b>literal</b>',{exact:true}).waitFor();
      a.revoked.add('alice');
      await a.live.revokeLiveEdits({userId:'alice',docId});
      await alice.getByText('Access to this document has ended.').waitFor();
      expect(await alice.getByText('Check the definition').count()).toBe(0);
      expect((await a.live.getHistory(docId,admin,{limit:1}))[0]?.revision).toBe(3);
    } finally {await browser.close();}
    expect(errors).toEqual([]);
  },60000);

  it.runIf(process.env.PRISM_CHROMIUM_PATH)('resumes a partial conflict review after an offline edit and tab reload without losing either independent change', async () => {
    const { launchResearchBrowser, mount, field } = await import('../../prism/tests/fixtures/research-editor-browser.js');
    const { port, options, live, netron } = await room();
    const browser = await launchResearchBrowser(port);
    const errors:string[]=[];
    try {
      const context = await browser.newContext();
      context.setDefaultTimeout(10000);
      const first = await context.newPage();
      const second = await context.newPage();
      for (const page of [first,second]) page.on('pageerror',error=>errors.push(error.message));
      const alice = {docId, userId:'alice', port, corpusId:options.corpusId};
      await mount(first,alice);
      const peer=Array.from(netron.peers.values())[0]!;
      await mount(second,{...alice,userId:'bob'});
      await peer.close();
      await first.getByText(/Offline/).waitFor();
      const replace=async(page:typeof first,from:number,to:number,text:string)=>{
        const source=page.getByRole('textbox',{name:'Markdown source'});
        await source.focus();
        await source.evaluate((input:HTMLTextAreaElement,[a,b])=>input.setSelectionRange(a!,b!),[from,to]);
        await page.keyboard.insertText(text);
      };
      for(const page of [first,second]) await page.getByRole('button',{name:'Edit source'}).click();
      await replace(first,0,7,'Local');
      await replace(first,6,11,'notes');
      await replace(first,0,0,'😀 ');
      await first.getByText(/Draft saved on this device/).waitFor();
      await replace(second,0,7,'Shared');
      await replace(second,7,12,'article');
      await replace(second,14,14,'!');
      await second.getByText(/Revision 4 · Saved/).waitFor();
      const button=(name:string)=>first.getByRole('button',{name,exact:true});
      await button('Sync now').click();
      const merge=first.getByRole('textbox',{name:'Merged Markdown'});
      await merge.waitFor();
      await first.getByText(/Revision 4 · /).waitFor();
      if(await button('Review latest changes').count()) await button('Review latest changes').click();
      await button('Keep saved').click();
      await first.getByText('Conflict 2 of 2').waitFor();
      await first.getByText(/Draft saved on this device/).waitFor();
      expect(await button('Save merged text').isDisabled()).toBe(true);
      first.once('dialog', dialog=>void dialog.accept());
      await first.reload();
      await mount(first,alice,merge);
      await button('Review latest changes').click();
      await first.getByText('Conflict 2 of 2').waitFor();
      expect(await button('Save merged text').isDisabled()).toBe(true);
      await button('Keep mine').click();
      expect(await merge.inputValue()).toBe('😀 Shared notes!');
      await button('Save merged text').click();
      await second.getByText(/Revision 5 · Saved/).waitFor();
      await second.getByRole('button',{name:'Visual'}).click();
      expect(await field(second).textContent()).toBe('😀 Shared notes!');
      const [head]=await live.getHistory(docId,admin,{limit:1});
      expect(head).toMatchObject({revision:5,content:'😀 Shared notes!',author:'alice'});
    } finally {await browser.close();}
    expect(errors).toEqual([]);
  },60000);

  it.runIf(process.env.PRISM_CHROMIUM_PATH)('reviews older revisions over Netron, rejects a stale restore and pushes a new revision to both editors', async () => {
    const { launchResearchBrowser, mount, field, insert } = await import('../../prism/tests/fixtures/research-editor-browser.js');
    const a = await room({}), b = await room({ peer: a });
    const browser = await launchResearchBrowser(a.port);
    const errors: string[] = [];
    try {
      const context = await browser.newContext();
      context.setDefaultTimeout(10000);
      const tab = async (userId: string, port: number) => {
        const page = await context.newPage();
        page.on('pageerror', e => errors.push(e.message));
        await page.goto('http://127.0.0.1:' + a.port + '/');
        await mount(page,{docId,userId,port,corpusId:a.options.corpusId});
        return page;
      };
      const alice = await tab('alice', a.port), bob = await tab('bob', b.port);
      const button = (name:string) => alice.getByRole('button',{ name, exact:true });
      await alice.setViewportSize({width:360,height:720});
      await alice.emulateMedia({colorScheme:'dark'});
      await insert(bob,'end',' v2');
      await alice.getByText(/Revision 2 · Saved/).waitFor();
      await button('History').click();
      const dialog=alice.getByRole('dialog',{name:'Revision history'});
      await dialog.locator('ins').filter({hasText:'v2'}).waitFor();
      await button('Restore this revision').click();
      await button('Confirm restore').waitFor();
      await insert(bob,'end',' v3');
      await dialog.getByText(/saved document changed/).waitFor();
      expect(await button('Confirm restore').count()).toBe(0);
      await button('Reload latest revisions').click();
      await button('Revision 2').click();
      await button('Compare other revisions with this one').click();
      await button('Revision 1').click();
      await dialog.locator('ins').filter({hasText:'v2'}).waitFor();
      expect(await dialog.locator('ins').allTextContents()).toEqual([' v2']);
      expect(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
      await button('Preview').click();
      await dialog.getByText(seed,{exact:true}).waitFor();
      await button('Restore this revision').click();
      await button('Confirm restore').click();
      await dialog.waitFor({state:'hidden'});
      for(const tab of [alice,bob]) {
        await tab.getByText(/Revision 4 · Saved/).waitFor();
        expect(await field(tab).textContent()).toBe(seed);
      }
      await button('History').click();
      await dialog.getByText('Restored from revision 1').waitFor();
      await button('Close history').click();
      const versions=await a.live.getHistory(docId,admin,{limit:4});
      expect(versions.map(v=>v.content)).toEqual([seed,seed+' v2 v3',seed+' v2',seed]);
      expect(versions[0]!.author).toBe('alice');
    } finally {await browser.close();}
    expect(errors).toEqual([]);
  },60000);

  it.runIf(process.env.PRISM_CHROMIUM_PATH)('publishes a continued table column atomically from page two and restores it on undo', async () => {
    const { launchResearchBrowser, mount } = await import('../../prism/tests/fixtures/research-editor-browser.js');
    const a = await room({}), b = await room({ peer: a });
    const docId = 'appendix.md';
    const tail = '\r\n' + ('x'.repeat(1200) + '\r\n\r\n').repeat(220);
    const seed = '| A | B |\r\n| --- | --- |\r\n' + '| 😀 | $x$ |\r\n'.repeat(1250) + tail;
    const original = seed.replace(' A ', ' Label ');
    const initial = await a.live.applyEdit({ docId, mode: 'range', baseHash: hash(seed), baseRevision: 0,
      from: 2, to: 3, patch: 'Label', operationId: 'label' }, admin, seed);
    expect(initial.hash).toBe(hash(original));
    const browser = await launchResearchBrowser(a.port);
    const errors: string[] = [];
    try {
      const context = await browser.newContext();
      context.setDefaultTimeout(15000);
      const tab = async (userId: string, port: number) => {
        const page = await context.newPage();
        page.on('pageerror', error => errors.push(error.message));
        await page.goto('http://127.0.0.1:' + a.port + '/');
        await mount(page, { docId, userId, port, corpusId: a.options.corpusId }, page.getByRole('table'));
        return page;
      };
      const first = await tab('one', a.port), second = await tab('two', b.port);
      await first.setViewportSize({ width: 390, height: 810 });
      const button = (name: string) => first.getByRole('button', { name, exact: true });
      await button('Next page').click();
      await first.getByRole('region', { name: /Page 2 of/ }).waitFor();
      await button('Edit column 2 heading').click();
      await first.getByRole('textbox', { name: 'Edit column 2 heading' }).fill('Power');
      await button('Apply').click();
      const saved = async (revision: number) => {
        const label = 'Live · Revision ' + revision + ' · Saved';
        for (const page of [first, second])
          await page.getByRole('status').filter({ hasText: label }).waitFor();
        return (await b.live.getHistory(docId, admin, { limit: 1 }))[0]!;
      };
      const renamed = original.replace(' B ', ' Power ');
      expect((await saved(2)).hash).toBe(hash(renamed));
      await second.getByRole('button', { name: 'Edit column 2 heading' }).filter({ hasText: 'Power' }).waitFor();
      await first.getByRole('textbox', { name: 'Row 1, column 1', exact: true }).focus();
      await button('Column actions').click();
      await first.getByRole('menuitem', { name: 'Insert column right' }).click();
      const updated = '| Label |  | Power |\r\n| --- | --- | --- |\r\n' + '| 😀 |  | $x$ |\r\n'.repeat(1250) + tail;
      expect((await saved(3)).hash).toBe(hash(updated));
      await second.getByRole('button', { name: 'Edit column 3 heading' }).waitFor();
      await button('Undo table change').click();
      expect((await saved(4)).hash).toBe(hash(renamed));
      await button('Redo table change').click();
      expect((await saved(5)).hash).toBe(hash(updated));
      expect(await first.getByRole('textbox', { name: 'Markdown source' }).count()).toBe(0);
      expect(await first.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    } finally { await browser.close(); }
    expect(errors).toEqual([]);
  }, 60000);

  it.runIf(process.env.PRISM_CHROMIUM_PATH)('returns to the exact repeated passage on page two after reloading a commented article', async () => {
    const { field, launchResearchBrowser, mount } = await import('../../prism/tests/fixtures/research-editor-browser.js');
    const { port, live, options } = await room();
    const article = 'repeated.md';
    const quote = 'repeated';
    const prefix = 'Lemma 😀 repeated, then ';
    const paragraph = prefix + quote + '. ' + 'Consider the same argument. '.repeat(40) + '\r\n\r\n';
    const content = paragraph.repeat(250);
    const title = '# Paper\r\n\r\n';
    const initial = await live.applyEdit({
      docId: article, mode: 'range', baseRevision: 0, baseHash: hash(content), from: 0, to: 0,
      patch: title, operationId: 'paper-title',
    }, admin, content);
    expect(initial.success).toBe(true);
    const browser = await launchResearchBrowser(port);
    const errors: string[] = [];
    try {
      const context = await browser.newContext();
      context.setDefaultTimeout(12000);
      const tab = await context.newPage();
      tab.on('pageerror', error => errors.push(error.message));
      const author = { docId: article, userId: 'alice', port, corpusId: options.corpusId };
      const click = (name: string) => tab.getByRole('button', { name, exact: true }).click();
      const first = tab.getByRole('region', { name: /^Page 1 of / });
      const second = tab.getByRole('region', { name: /^Page 2 of / });
      await mount(tab, author);
      await first.waitFor();
      await click('Next page');
      const offset = Number(await second.getAttribute('data-source-from'));
      expect(offset).toBeGreaterThan(title.length);
      // Every paragraph on every page contains both occurrences. Select the
      // second one in the third paragraph, after an astral character.
      const blocks = '[data-research-block] > p';
      const selected = field(tab).locator(blocks).nth(2);
      const start = offset + 2 * paragraph.length + prefix.length;
      expect((title + content).slice(start, start + quote.length)).toBe(quote);
      await selected.evaluate((p, { from, to }) => {
        (p.closest('[contenteditable]') as HTMLElement).focus();
        window.getSelection()!.setBaseAndExtent(p.firstChild!, to, p.firstChild!, from);
      }, { from: prefix.length, to: prefix.length + quote.length });
      await click('Comments');
      await tab.getByRole('textbox', { name: 'Comment on selection' }).fill('Explain this occurrence');
      await click('Post comment');
      await tab.getByText('Explain this occurrence', { exact: true }).waitFor();
      const saved = await live.listLiveDiscussions({ docId: article }, admin);
      expect(saved).toMatchObject({
        headRevision: 1, headHash: initial.hash,
        threads: [{ from: start, to: start + quote.length, quote, detached: false }],
      });
      await click('Previous page');
      await first.waitFor();
      await tab.reload();
      await mount(tab, author);
      await first.waitFor();
      await click('Comments');
      await click('Show passage');
      expect(Number(await second.getAttribute('data-source-from'))).toBe(offset);
      await expect.poll(() => selected.evaluate(p => {
        const selection = window.getSelection();
        if (!selection?.rangeCount) return;
        const range = selection.getRangeAt(0);
        if (!p.contains(range.startContainer) || !p.contains(range.endContainer)) return;
        const before = document.createRange();
        before.selectNodeContents(p);
        before.setEnd(range.startContainer, range.startOffset);
        return [before.toString(), range.toString()];
      }), { timeout: 6000 }).toEqual([prefix, quote]);
      expect(await tab.getByRole('textbox', { name: 'Markdown source' }).count()).toBe(0);
      // Review the same visual range, leave the window, then return by the
      // proposal's persisted offset. No other occurrence should change.
      await click('Review');
      await click('Suggest edit');
      const proposed = tab.getByRole('textbox', { name: 'Proposed text' });
      expect(await proposed.inputValue()).toBe(quote);
      await proposed.fill('revised');
      await click('Propose change');
      await tab.locator('ins').filter({ hasText: 'revised' }).waitFor();
      await click('Previous page');
      await first.waitFor();
      await click('Show passage');
      await second.waitFor();
      await selected.locator('[data-suggestion]').waitFor();
      await click('Accept');
      await tab.getByText('Live · Revision 2 · Saved').waitFor();
      const expected = initial.content!.slice(0, start) + 'revised' + initial.content!.slice(start + quote.length);
      const [accepted] = await live.getHistory(article, admin, { limit: 1 });
      expect(accepted?.hash).toBe(hash(expected));
      expect((await live.listLiveDiscussions({ docId: article }, admin)).threads[0]).toMatchObject({
        quote, detached: true, from: null, to: null,
      });
    } finally { await browser.close(); }
    expect(errors).toEqual([]);
  }, 60000);

  it.runIf(process.env.PRISM_CHROMIUM_PATH)('shares selections and edits across two Netron instances and adjacent pages of a million-character article', async () => {
    const { field, launchResearchBrowser, mount } = await import('../../prism/tests/fixtures/research-editor-browser.js');
    const primary = await room({});
    const { port, options, live } = primary;
    const secondary = await room({ peer: primary });
    expect(secondary.port).not.toBe(port);
    if (process.env.LUMEN_REDIS_SOCKET) expect(secondary.bus).not.toBe(primary.bus);
    const article = 'paper.md';
    const section = (n: number) => '## Section ' + n + '\r\n\r\n' +
      'Observation ' + n + ' 🔬, proof of $x^2$ and **repeated** text. ' +
      'Another line of the argument. '.repeat(44) + '\r\n\r\n';
    const content = Array.from({ length: 768 }, (_, i) => section(i)).join('');
    expect(content.length).toBeGreaterThan(1_000_000);
    const initial = await live.applyEdit({
      docId: article, mode: 'range', baseHash: hash(content), baseRevision: 0,
      from: 0, to: 0, patch: '# Article\r\n\r\n', operationId: 'title',
    }, admin, content);
    expect(initial.success).toBe(true);
    const browser = await launchResearchBrowser(port);
    const errors: string[] = [];
    try {
      const context = await browser.newContext();
      context.setDefaultTimeout(15000);
      const tab = async (userId: string, node: typeof primary) => {
        const page = await context.newPage();
        page.on('pageerror', error => errors.push(error.message));
        await page.goto('http://127.0.0.1:' + port + '/');
        await mount(page, { docId: article, userId, port: node.port, corpusId: options.corpusId });
        return page;
      };
      const first = await tab('alice', primary), second = await tab('bob', secondary);
      const advance = async (page: typeof first) => {
        await page.getByRole('button', { name: 'Next page', exact: true }).click();
        const region = page.locator('[data-article-window]');
        await expect.poll(async () => Number(await region.getAttribute('data-source-from'))).toBeGreaterThan(0);
        return Number(await region.getAttribute('data-source-from'));
      };
      const offset = await advance(first);
      expect(await advance(second)).toBe(offset);
      const paragraph = field(first).locator('p').first();
      const text = await paragraph.textContent();
      const start = initial.content!.indexOf(text!.slice(0, 14), offset);
      expect(start).toBeGreaterThanOrEqual(offset);
      // Use a real browser selection inside the second article window.
      await paragraph.evaluate(p => {
        (p.closest('[contenteditable]') as HTMLElement).focus();
        window.getSelection()!.setBaseAndExtent(p.firstChild!, 11, p.firstChild!, 0);
      });
      const highlight = field(second).locator('.prism-science__selection');
      await expect.poll(() => highlight.allTextContents(), { timeout: 5000 }).toEqual(['Observation']);
      const prefix = 'Before the article.\r\n\r\n';
      const earlier = await live.applyEdit({
        docId: article, mode: 'range', baseRevision: 1, baseHash: initial.hash!,
        from: 0, to: 0, patch: prefix, operationId: 'preface',
      }, admin);
      expect(earlier.success).toBe(true);
      for (const page of [first, second]) {
        await page.getByRole('status').filter({ hasText: 'Live · Revision 2 · Saved' }).waitFor();
        expect(Number(await page.locator('[data-article-window]').getAttribute('data-source-from'))).toBe(offset + prefix.length);
      }
      await expect.poll(() => highlight.allTextContents(), { timeout: 5000 }).toEqual(['Observation']);
      await first.keyboard.insertText('Conclusion');
      await second.getByRole('status').filter({ hasText: 'Live · Revision 3 · Saved' }).waitFor();
      expect(await field(second).locator('p').first().textContent()).toBe('Conclusion' + text!.slice(11));
      const [head] = await live.getHistory(article, admin, { limit: 1 });
      const expected = prefix + initial.content!.slice(0, start) + 'Conclusion' + initial.content!.slice(start + 11);
      if (head && head.hash !== hash(expected)) {
        let at = 0;
        while (at < expected.length && expected[at] === head.content[at]) at++;
        expect({at,start,revision:head.revision,text:head.content.slice(at-22,at+42),length:head.content.length})
          .toEqual({at,start,revision:3,text:expected.slice(at-22,at+42),length:expected.length});
      }
      expect(head?.hash).toBe(hash(expected));
      expect(head?.author).toBe('alice');
      const boundary = Number(await first.locator('[data-article-window]').getAttribute('data-source-to'));
      const blocks = '[data-research-block] > p';
      const count = await field(first).locator(blocks).count();
      for (const page of [second, first]) {
        await page.getByRole('button', { name: 'Include next page' }).click();
        await page.getByRole('region', { name: /Pages 2–3 of/ }).waitFor();
      }
      const suffix = 'Another line of the argument.';
      const from = expected.lastIndexOf(suffix, boundary);
      const to = expected.indexOf('Observation', boundary) + 'Observation'.length;
      expect(from).toBeLessThan(boundary);
      expect(to).toBeGreaterThan(boundary);
      await field(first).evaluate((el, { count, suffix, blocks }) => {
        const paragraphs = el.querySelectorAll(blocks);
        const find = (index: number, word: string) => {
          const paragraph = paragraphs[index]!;
          const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT);
          let match: Node | undefined;
          for (let node = walker.nextNode(); node; node = walker.nextNode())
            if (node.textContent?.includes(word)) match = node;
          if (!match) throw Error('Expected ' + word + ' in ' + paragraph.outerHTML.slice(-200));
          return match;
        };
        const a = find(count - 1, suffix), b = find(count, 'Observation');
        (el as HTMLElement).focus();
        window.getSelection()!.setBaseAndExtent(a, a.textContent!.lastIndexOf(suffix), b, 'Observation'.length);
      }, { count, suffix, blocks });
      await expect.poll(async () => {
        const parts = await highlight.allTextContents();
        return parts[0]?.startsWith(suffix) && parts.at(-1) === 'Observation';
      }, { timeout: 5000 }).toBe(true);
      await first.keyboard.insertText('Combined');
      await second.getByRole('status').filter({ hasText: 'Live · Revision 4 · Saved' }).waitFor();
      const [joined] = await secondary.live.getHistory(article, admin, { limit: 1 });
      const combined = expected.slice(0, from) + 'Combined' + expected.slice(to);
      if (joined?.hash !== hash(combined)) {
        let at = 0;
        while (at < combined.length && combined[at] === joined?.content[at]) at++;
        expect(joined?.content.slice(Math.max(0, at-30),at+50)).toBe(combined.slice(Math.max(0, at-30),at+50));
      }
      expect(joined?.hash).toBe(hash(combined));
      await first.keyboard.press('ControlOrMeta+z');
      await second.getByRole('status').filter({ hasText: 'Live · Revision 5 · Saved' }).waitFor();
      expect((await live.getHistory(article, admin, { limit: 1 }))[0]?.hash).toBe(hash(expected));
    } finally { await browser.close(); }
    expect(errors).toEqual([]);
  }, 60000);

  it.runIf(process.env.PRISM_CHROMIUM_PATH)('synchronizes visual edits, local undo and a reopened offline draft across two Chrome tabs', async () => {
    const { field, insert, launchResearchBrowser, mount } = await import('../../prism/tests/fixtures/research-editor-browser.js');
    const { port, filename, options, live, revoked, netron } = await room();
    const browser = await launchResearchBrowser(port);
    const errors: string[] = [];
    try {
      const context = await browser.newContext();
      const tab = async (userId: string, revision = 1) => {
        const page = await context.newPage();
        page.on('pageerror', error => errors.push(error.message));
        await mount(page, { docId, userId, port, corpusId: options.corpusId });
        await page.getByRole('status').filter({ hasText: 'Live · Revision ' + revision + ' · Saved' }).waitFor();
        return page;
      };
      const first = await tab('alice');
      const peer = Array.from(netron.peers.values())[0]!;
      const bob = await tab('bob');
      // A selection is transient. Check the visible decorations, then the
      // ordinary text and revision log for evidence of accidental writes.
      const caret = field(bob).locator('.prism-science__caret');
      const highlighted = field(bob).locator('.prism-science__selection');
      await field(first).press('ControlOrMeta+a');
      await field(first).press('ArrowLeft');
      await expect.poll(() => caret.count(), { timeout: 4000 }).toBe(1);
      await field(first).press('Shift+ArrowRight');
      await field(first).press('Shift+ArrowRight');
      await expect.poll(() => highlighted.allTextContents(), { timeout: 4000 }).toEqual(['Pr']);
      expect(await field(bob).textContent()).toBe(seed);
      expect(await field(first).locator('.prism-science__caret').count()).toBe(0);
      await field(first).press('ArrowRight');
      await expect.poll(() => highlighted.count(), { timeout: 4000 }).toBe(0);
      await first.getByRole('button', { name: 'Preview', exact: true }).click();
      await expect.poll(() => caret.count(), { timeout: 4000 }).toBe(0);
      await first.getByRole('button', { name: 'Visual', exact: true }).click();
      const prefix = '🔬 ';
      await insert(first, 'start', prefix);
      await expect.poll(() => field(bob).textContent(), { timeout: 4000 }).toBe(prefix + seed);
      await insert(bob, 'end', '!');
      await expect.poll(() => field(first).textContent(), { timeout: 4000 }).toBe(prefix + seed + '!');
      await field(first).press('ControlOrMeta+z');
      await expect.poll(() => field(bob).textContent(), { timeout: 4000 }).toBe(seed + '!');
      expect(await field(first).textContent()).toBe(seed + '!');

      // This fixture intentionally disables automatic reconnection. Lose the
      // socket, close the tab, then recover its slot in a new editor instance.
      await peer.close();
      await first.getByRole('status').filter({ hasText: 'Offline' }).waitFor();
      await insert(first, 'end', ' offline');
      await first.getByRole('status').filter({ hasText: 'Draft saved on this device' }).waitFor();
      await first.close();
      await insert(bob, 'start', 'New ');
      await bob.getByRole('status').filter({ hasText: 'Live · Revision 5 · Saved' }).waitFor();
      const alice = await tab('alice', 6);
      const final = 'New ' + seed + '! offline';
      await expect.poll(() => field(bob).textContent(), { timeout: 4000 }).toBe(final);
      expect(await field(alice).textContent()).toBe(final);

      // A separate SQLite connection sees the committed edits, in order, with
      // authors assigned from the admitted sockets.
      const { manager } = await openAuthoringDatabase(filename, false);
      const db = await manager.getConnection<LumenAuthoringDatabase>();
      const revisions = await db.selectFrom('lumen_document_revisions')
        .select(['revision', 'author', 'content']).where('corpus', '=', options.corpusId)
        .where('path', '=', docId).orderBy('revision').execute();
      expect(revisions).toEqual([
        { revision: 0, author: admin.userId, content: '' },
        { revision: 1, author: admin.userId, content: seed },
        { revision: 2, author: 'alice', content: prefix + seed },
        { revision: 3, author: 'bob', content: prefix + seed + '!' },
        { revision: 4, author: 'alice', content: seed + '!' },
        { revision: 5, author: 'bob', content: 'New ' + seed + '!' },
        { revision: 6, author: 'alice', content: final },
      ]);
      revoked.add('bob');
      await live.revokeLiveEdits({ userId: 'bob', docId });
      await expect.poll(() => bob.getByRole('alert').textContent(), { timeout: 4000 }).toBe('Access to this document has ended.');
      expect(await field(bob).count()).toBe(0);
      expect(await field(alice).textContent()).toBe(final);
    } finally { await browser.close(); }
    expect(errors).toEqual([]);
  }, 45000);

  it('updates a second Prism session without polling and clears its unsaved draft on idle revocation', async () => {
    const { live, newSocket, revoked } = await room();
    const tab = (user: string) => {
      const transport = createNetronResearchTransport(newSocket(), {
        authorize: async socket => {
          const auth = await socket.runTask<{ success: boolean }>('authenticate', { token: user });
          if (!auth.success) throw Object.assign(Error('Access ended'), { status: 401 });
        },
      });
      const read = vi.spyOn(transport, 'readLiveEdits');
      const session = new ResearchCollaboration({ docId, transport });
      const close = session.connect();
      return { session, close, read };
    };
    const alice = tab('alice'), bob = tab('bob');
    try {
      for (const { session } of [alice, bob]) {
        await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({
          status: 'ready', connection: 'live', source: seed, revision: 1, syncing: false,
        }));
      }
      expect(bob.read).not.toHaveBeenCalled();
      expect(alice.session.edit(edit, seed)).toBe(true);
      await alice.session.synchronize();
      const updated = edit.patch + seed;
      await vi.waitFor(() => expect(bob.session.getSnapshot()).toMatchObject({
        status: 'ready', source: updated, revision: 2, pending: 0, syncing: false,
      }));
      expect(bob.read).toHaveBeenCalledTimes(1);
      expect(bob.session.edit({ from: 0, to: 0, patch: 'unsaved' }, updated)).toBe(true);
      revoked.add('bob');
      await live.revokeLiveEdits({ userId: 'bob', docId });
      await vi.waitFor(() => expect(bob.session.getSnapshot()).toMatchObject({
        status: 'denied', source: undefined, pending: 0,
      }));
      expect(bob.read).toHaveBeenCalledTimes(1);
      expect(alice.session.getSnapshot()).toMatchObject({ status: 'ready', source: updated, revision: 2 });
      revoked.delete('bob');
      const restored = tab('bob');
      try {
        await vi.waitFor(() => expect(restored.session.getSnapshot()).toMatchObject({
          status: 'ready', connection: 'live', revision: 2, source: updated,
        }));
        expect(bob.session.getSnapshot().status).toBe('denied');
      } finally { restored.close(); }
    } finally { alice.close(); bob.close(); }
  });

  it('shares one login across documents, closing a sibling and reconnecting both sessions on one peer', async () => {
    const { live, newSocket, netron } = await room();
    const other = 'other.md';
    await live.applyEdit({ docId: other, patch: seed, baseRevision: 0, baseHash: hash('') }, admin);
    const socket = newSocket(true);
    const authorize = vi.fn(async () => {
      expect(await socket.runTask('authenticate', { token: 'staff' })).toMatchObject({ success: true });
    });
    const transport = createNetronResearchTransport(socket, { authorize });
    const a = new ResearchCollaboration({ docId, transport });
    const b = new ResearchCollaboration({ docId: other, transport });
    const close = a.connect(), detach = b.connect();
    const ready = async (session: ResearchCollaboration, revision: number) => {
      await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({
        status: 'ready', connection: 'live', revision, syncing: false,
      }), { timeout: 3000 });
    };
    await ready(a, 1);
    await ready(b, 1);
    expect(authorize).toHaveBeenCalledTimes(1);
    detach();
    const sibling = new ResearchCollaboration({ docId: other, transport });
    const release = sibling.connect();
    try {
      await ready(sibling, 1);
      expect(authorize).toHaveBeenCalledTimes(1);
      const ack = await live.applyEdit(edit, admin);
      await ready(a, 2);
      expect(sibling.getSnapshot().revision).toBe(1);
      const old = Array.from(netron.peers.values())[0]!;
      await old.close();
      await live.applyEdit({ ...edit, docId: other }, admin);
      await live.applyEdit({ ...edit, baseRevision: 2, baseHash: ack.hash!, operationId: 'next' }, admin);
      await ready(a, 3);
      await ready(sibling, 2);
      expect(authorize).toHaveBeenCalledTimes(2);
      expect(sibling.getSnapshot().source).toBe(edit.patch + seed);
      expect(a.getSnapshot().source).toBe(edit.patch + edit.patch + seed);
    } finally { release(); close(); }
  }, 10000);

  it('delivers an opaque wake-up only to the admitted peer, then reads from its cursor', async () => {
    const { live, connect } = await room();
    const alice = await connect('alice'), bob = await connect('bob');
    expect(await alice.subscribe('one')).toEqual({ subscriptionId: 'one' });
    expect(await bob.unsubscribe('one')).toEqual({ success: true });
    const ack = await live.applyEdit(edit, admin);
    expect(ack).toMatchObject({ success: true });
    await vi.waitFor(() => expect(alice.notices).toEqual([{ subscriptionId: 'one', type: 'changed' }]));
    expect(await alice.invoke('readLiveEdits', cursor)).toMatchObject({ changes: [{ revision: 2, patch: edit.patch }] });
    expect(bob.notices).toEqual([]);
  });

  it('scopes matching IDs to their peers and refuses forged or unauthorized subscriptions', async () => {
    const { live, connect } = await room();
    const alice = await connect('alice'), bob = await connect('bob'), reader = await connect('reader');
    await expect(reader.subscribe('one')).rejects.toThrow();
    await expect(alice.invoke('subscribeLiveEdits', { docId, subscriptionId: 'one', userId: 'bob' })).rejects.toThrow();
    await expect(alice.subscribe('bad id')).rejects.toThrow();
    await alice.subscribe('one');
    await expect(alice.subscribe('one')).rejects.toThrow();
    await bob.subscribe('one');
    await alice.unsubscribe('one');
    await live.applyEdit(edit, admin);
    await vi.waitFor(() => expect(bob.notices).toEqual([{ subscriptionId: 'one', type: 'changed' }]));
    expect(alice.notices).toEqual([]);
    expect(reader.notices).toEqual([]);
  });

  it('retains commits during admission and refuses a late grant after revocation', async () => {
    const { live, connect } = await room();
    const alice = await connect('alice');
    const original = live.getDocument.bind(live);
    const read = vi.spyOn(live, 'getDocument');
    const pause = () => {
      const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
      read.mockImplementationOnce(async path => {
        const current = await original(path);
        started.resolve();
        await resume.promise;
        return current;
      });
      return { started: started.promise, resume: resume.resolve };
    };
    const start = pause();
    const admission = alice.subscribe('pending');
    await start.started;
    await live.applyEdit(edit, admin);
    start.resume();
    await expect(admission).resolves.toEqual({ subscriptionId: 'pending' });
    await vi.waitFor(() => expect(alice.notices).toEqual([{ subscriptionId: 'pending', type: 'changed' }]));
    await alice.unsubscribe('pending');
    const late = pause();
    const refused = expect(alice.subscribe('delayed')).rejects.toThrow();
    await late.started;
    await live.revokeLiveEdits({ userId: 'alice' });
    late.resume();
    await refused;
    await vi.waitFor(() => expect(alice.notices.at(-1)).toEqual({ subscriptionId: 'delayed', type: 'denied' }));
  });

  it('pushes discussion invalidations between rooms without clearing selections or leaking a message', async () => {
    const a = await room({}), b = await room({ peer: a });
    const alice = await a.connect('alice'), bob = await b.connect('bob'), reader = await b.connect('reader');
    await alice.subscribe('a');
    await bob.subscribe('b');
    const mark = { revision: 1, hash: hash(seed), anchor: 1, head: 3 };
    await alice.invoke('updateLiveSelection', { subscriptionId: 'a', selection: mark });
    await vi.waitFor(() => expect(bob.notices.at(-1)).toMatchObject({ type: 'presence', peers: [mark] }));
    const publish = vi.spyOn(a.bus, 'publish');
    const request = { action: 'create', docId, operationId: 'private-operation', baseRevision: 1,
      baseHash: hash(seed), from: 0, to: 7, quote: 'Private', body: 'Explain this term' };
    const ack = { id: 1, version: 1, success: true };
    await expect(reader.invoke('writeLiveDiscussion', request)).rejects.toThrow();
    expect(await alice.invoke('writeLiveDiscussion', request)).toEqual(ack);
    expect(await alice.invoke('writeLiveDiscussion', request)).toEqual(ack);
    await vi.waitFor(() => expect(bob.notices.at(-1)).toEqual({ subscriptionId: 'b', type: 'discussions' }));
    expect(await bob.invoke('getLiveDiscussion', { docId, id: 1 }))
      .toMatchObject({ thread: { author: 'alice', body: request.body }, replies: [] });
    const signals = publish.mock.calls.filter(([, notice]) => notice.type === 'discussions');
    expect(signals).toHaveLength(1);
    expect(signals[0]![1]).toEqual({ origin: expect.any(String), document: hash(docId), type: 'discussions' });
    const late = await b.connect('late');
    await late.subscribe('late');
    await vi.waitFor(() => expect(late.notices.at(-1)).toMatchObject({ type: 'presence', peers: [mark] }));
    expect(bob.notices.filter(n => n.type !== 'presence')).toEqual([{ subscriptionId: 'b', type: 'discussions' }]);
    b.revoked.add('bob');
    expect(await alice.invoke('writeLiveDiscussion', {
      docId, id: 1, version: 1, operationId: 'resolve', action: 'resolve',
    })).toEqual({ success: true, id: 1, version: 2 });
    await vi.waitFor(() => expect(bob.notices.at(-1)).toEqual({ subscriptionId: 'b', type: 'denied' }));
  });

  it('propagates commits and idle revocation through Titan Events without exposing edits or identity', async () => {
    const { live, connect, options, filename, bus } = await room();
    const publish = vi.spyOn(bus, 'publish');
    const writer = new LiveEditService(options, (await openAuthoringDatabase(filename)).manager);
    const alice = await connect('alice'), bob = await connect('bob');
    await alice.subscribe('active');
    await bob.subscribe('other');
    const read = vi.spyOn(live, 'getDocument');
    const ack = await writer.applyEdit(edit, admin);
    expect(await writer.applyEdit(edit, admin)).toEqual(ack);
    expect(publish).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(alice.notices).toEqual([{ subscriptionId: 'active', type: 'changed' }]));
    await writer.revokeLiveEdits({ userId: 'alice', docId });
    await vi.waitFor(() => expect(alice.notices.at(-1)).toEqual({ subscriptionId: 'active', type: 'denied' }));
    expect(bob.notices).toEqual([{ subscriptionId: 'other', type: 'changed' }]);
    expect(read).toHaveBeenCalledTimes(1);
    const sent = JSON.stringify(publish.mock.calls);
    for (const secret of [docId, edit.patch, edit.operationId, seed, 'alice', admin.userId, options.corpusId])
      expect(sent).not.toContain(secret);
    await writer.applyEdit({ ...edit, baseHash: ack.hash!, baseRevision: 2, operationId: 'remote-2' }, admin);
    await vi.waitFor(() => expect(bob.notices).toHaveLength(2));
    expect(alice.notices).toHaveLength(2);
  });

  it('coalesces edits while a document check is pending and suppresses late delivery after a revoke', async () => {
    const { live, connect } = await room();
    const alice = await connect('alice'), bob = await connect('bob');
    await alice.subscribe('one');
    await bob.subscribe('two');
    const original = live.getDocument.bind(live);
    const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const read = vi.spyOn(live, 'getDocument').mockImplementationOnce(async path => {
      const snapshot = await original(path);
      started.resolve();
      await resume.promise;
      return snapshot;
    });
    const ack = await live.applyEdit(edit, admin);
    await started.promise;
    await live.applyEdit({ ...edit, baseHash: ack.hash!, baseRevision: 2, operationId: 'next' }, admin);
    await live.revokeLiveEdits({ userId: 'alice' });
    resume.resolve();
    await vi.waitFor(() => expect(bob.notices).toEqual([{ subscriptionId: 'two', type: 'changed' }]));
    expect(alice.notices).toEqual([{ subscriptionId: 'one', type: 'denied' }]);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('terminates a revoked token on a commit and a token with an expiry even on an idle document', async () => {
    const { live, connect, revoked, expires } = await room();
    const alice = await connect('alice');
    await alice.subscribe('session');
    revoked.add('alice');
    await live.applyEdit(edit, admin);
    await vi.waitFor(() => expect(alice.notices).toEqual([{ subscriptionId: 'session', type: 'denied' }]));
    expires.set('bob', new Date(Date.now() + 500));
    const bob = await connect('bob');
    await bob.subscribe('expiring');
    await vi.waitFor(() => expect(bob.notices).toEqual([{ subscriptionId: 'expiring', type: 'denied' }]), { timeout: 2000 });
  });

  it('does not advertise a document that no longer grants access to its subscriber', async () => {
    const { live, connect } = await room();
    const alice = await connect();
    await alice.subscribe('session');
    const secret = '---\naccess: confidential\n---\n';
    expect(await live.applyEdit({ ...edit, patch: secret }, admin)).toMatchObject({ success: true });
    await vi.waitFor(() => expect(alice.notices).toEqual([{ subscriptionId: 'session', type: 'denied' }]));
    await expect(alice.subscribe('again')).rejects.toThrow();
  });

  it('resumes the cursor on a new WebSocket peer and closes the last subscription on shutdown', async () => {
    const { live, connect, netron, service } = await room();
    const alice = await connect('alice', true);
    await alice.subscribe('lost');
    const ready = Promise.withResolvers<void>();
    alice.socket.on('reconnect', () => ready.resolve());
    const old = Array.from(netron.peers.values())[0]!;
    await old.close();
    const ack = await live.applyEdit(edit, admin);
    await ready.promise;
    expect(await alice.socket.runTask('authenticate', { token: 'alice' })).toMatchObject({ success: true });
    await alice.subscribe('fresh');
    expect(await alice.invoke('readLiveEdits', cursor)).toMatchObject({ changes: [{ revision: 2, hash: ack.hash }] });
    await live.applyEdit({ ...edit, baseHash: ack.hash!, baseRevision: 2, operationId: 'remote-2' }, admin);
    await vi.waitFor(() => expect(alice.notices).toEqual([{ subscriptionId: 'fresh', type: 'changed' }]));
    service.onDestroy();
    await vi.waitFor(() => expect(alice.notices.at(-1)).toEqual({ subscriptionId: 'fresh', type: 'closed' }));
    await expect(alice.subscribe('late')).rejects.toThrow();
  }, 8000);
});

describe('ephemeral Lumen selections', () => {
  const selection = { revision: 1, hash: hash(seed), anchor: 4, head: 1 };
  const empty = { type: 'presence', subscriptionId: 'b', peers: [] };
  const firstId = (notices: LiveEditNotice[]) => {
    const message = notices.at(-1);
    if (message?.type !== 'presence' || !message.peers[0]) throw Error('No live peer');
    return message.peers[0].id;
  };

  it('pins the sender, document and UTF-16 boundaries and sends no identity or text', async () => {
    const { live, connect, bus } = await room();
    const content = 'ab🌍\r\nZ';
    await live.applyEdit({ docId, mode: 'replace', patch: content, baseRevision: 1, baseHash: hash(seed) }, admin);
    await live.applyEdit({ docId: 'other.md', patch: content, baseRevision: 0, baseHash: hash('') }, admin);
    const alice = await connect('alice'), bob = await connect('bob'), self = await connect('alice');
    await alice.subscribe('a');
    await bob.subscribe('b');
    await self.subscribe('self');
    await bob.invoke('subscribeLiveEdits', { subscriptionId: 'other', docId: 'other.md' });
    const publish = vi.spyOn(bus, 'publish');
    const mark = { revision: 2, hash: hash(content), anchor: 7, head: 2 };
    const update = { subscriptionId: 'a', selection: mark };
    await expect(bob.invoke('updateLiveSelection', update)).rejects.toThrow();
    for (const spoof of [{ userId: 'bob' }, { docId: 'other.md' }, { author: 'bob' }, { subscriptionId: 'unknown' }])
      await expect(alice.invoke('updateLiveSelection', { ...update, ...spoof })).rejects.toThrow();
    for (const invalid of [
      { anchor: 3 }, { head: 5 }, { head: 8 }, { head: -1 }, { head: 1.1 }, { id: 'bob' }, { hash: 'bad' },
    ]) await expect(alice.invoke('updateLiveSelection', { ...update, selection: { ...mark, ...invalid } })).rejects.toThrow();
    for (const stale of [{ revision: 1 }, { hash: hash('different') }])
      expect(await alice.invoke('updateLiveSelection', { ...update, selection: { ...mark, ...stale } }))
        .toEqual({ success: false, conflict: true });
    expect(await alice.invoke('updateLiveSelection', update)).toEqual({ success: true });
    await vi.waitFor(() => expect(bob.notices).toHaveLength(1));
    const id = firstId(bob.notices);
    expect(id).toMatch(/^[a-f0-9-]{36}$/);
    expect(bob.notices).toEqual([{ ...empty, peers: [{ id, ...mark }] }]);
    const late = await connect('later');
    await late.subscribe('new');
    await vi.waitFor(() => expect(late.notices).toEqual([{ type: 'presence', subscriptionId: 'new', peers: [{ id, ...mark }] }]));
    const caret = { ...mark, anchor: 0, head: 0 };
    await alice.invoke('updateLiveSelection', { ...update, selection: caret });
    await vi.waitFor(() => expect(bob.notices.at(-1)).toEqual({ ...empty, peers: [{ id, ...caret }] }));
    await alice.invoke('updateLiveSelection', { ...update, selection: null });
    await vi.waitFor(() => expect(bob.notices.at(-1)).toEqual(empty));
    expect(alice.notices).toEqual([]);
    expect(self.notices).toEqual([]);
    expect(publish).not.toHaveBeenCalled();
    expect(await live.getHistory(docId, admin)).toHaveLength(3);
  });

  it('removes a cursor on unsubscribe, disconnect, revocation and token expiry', async () => {
    const { live, connect, expires } = await room();
    const alice = await connect('alice'), bob = await connect('bob');
    await bob.subscribe('b');
    const start = async (peer: typeof alice, id: string) => {
      await peer.subscribe(id);
      await peer.invoke('updateLiveSelection', { subscriptionId: id, selection });
      await vi.waitFor(() => expect(bob.notices.at(-1)).toMatchObject({ peers: [selection] }));
      return firstId(bob.notices);
    };
    const one = await start(alice, 'first');
    await alice.unsubscribe('first');
    await vi.waitFor(() => expect(bob.notices.at(-1)).toEqual(empty));
    expect(await start(alice, 'second')).not.toBe(one);
    await alice.socket.disconnect();
    await vi.waitFor(() => expect(bob.notices.at(-1)).toEqual(empty));
    const carol = await connect('carol');
    await start(carol, 'third');
    await live.revokeLiveEdits({ userId: 'carol' });
    await vi.waitFor(() => expect(bob.notices.at(-1)).toEqual(empty));
    await expect(carol.invoke('updateLiveSelection', { subscriptionId: 'third', selection })).rejects.toThrow();
    expires.set('guest', new Date(Date.now() + 600));
    await start(await connect('guest'), 'fourth');
    await vi.waitFor(() => expect(bob.notices.at(-1)).toEqual(empty), { timeout: 2000 });
  });

  it('coalesces motion without reloading the chapter and clears sent coordinates on a new commit', async () => {
    const { live, connect } = await room();
    const alice = await connect('alice'), bob = await connect('bob');
    await alice.subscribe('a');
    await bob.subscribe('b');
    const document = vi.spyOn(live, 'getDocument');
    const metadata = vi.spyOn(live, 'getDocumentVersion');
    await Promise.all(Array.from({ length: 10 }, (_, head) => alice.invoke('updateLiveSelection', {
      subscriptionId: 'a', selection: { ...selection, head },
    })));
    await vi.waitFor(() => expect(bob.notices.at(-1)).toMatchObject({ peers: [{ ...selection, head: 9 }] }));
    expect(metadata.mock.calls.length).toBeLessThan(10);
    expect(document).not.toHaveBeenCalled();
    await live.applyEdit(edit, admin);
    await vi.waitFor(() => expect(bob.notices.at(-1)).toEqual(empty));
    expect(bob.notices).toContainEqual({ subscriptionId: 'b', type: 'changed' });
    expect(await alice.invoke('updateLiveSelection', { subscriptionId: 'a', selection }))
      .toEqual({ success: false, conflict: true });
  });

  it('admits a position on a just-acknowledged commit while its projection is still being checked', async () => {
    const { live, connect, service } = await room();
    const alice = await connect('alice'), bob = await connect('bob');
    await alice.subscribe('a');
    await bob.subscribe('b');
    const original = live.getDocument.bind(live);
    const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const read = vi.spyOn(live, 'getDocument').mockImplementationOnce(async path => {
      started.resolve();
      await resume.promise;
      return original(path);
    });
    const ack = await alice.invoke('saveLiveEdit', edit);
    await started.promise;
    const latest = { ...selection, revision: ack.revision, hash: ack.hash };
    const update = vi.spyOn(service, 'updateLiveSelection');
    const receipt = alice.invoke('updateLiveSelection', { subscriptionId: 'a', selection: latest });
    try { await vi.waitFor(() => expect(update).toHaveBeenCalledOnce()); }
    finally { resume.resolve(); }
    await expect(receipt).resolves.toEqual({ success: true });
    await vi.waitFor(() => expect(bob.notices.at(-1)).toMatchObject({ peers: [latest] }));
    expect(read).toHaveBeenCalledOnce();
  });

  it('keeps delivering the latest position when movements outpace the recipient authority check', async () => {
    const { netron, connect } = await room();
    const alice = await connect('alice'), bob = await connect('bob');
    await alice.subscribe('a');
    await bob.subscribe('b');
    const auth = netron.authenticationManager!;
    const original = auth.revalidateContext.bind(auth);
    const started = Promise.withResolvers<void>(), first = Promise.withResolvers<void>(), later = Promise.withResolvers<void>();
    let calls = 0;
    vi.spyOn(auth, 'revalidateContext').mockImplementation(async context => {
      if (context.userId === 'bob') {
        started.resolve();
        await (++calls === 1 ? first : later).promise;
      }
      return original(context);
    });
    const move = (head: number) => alice.invoke('updateLiveSelection', {
      subscriptionId: 'a', selection: { ...selection, head },
    });
    try {
      await move(2);
      await started.promise;
      await move(3);
      first.resolve();
      await vi.waitFor(() => expect(bob.notices[0]).toMatchObject({ peers: [{ ...selection, head: 3 }] }));
    } finally { first.resolve(); later.resolve(); }
  });

  it('discards stale positions when a commit was missed on the invalidation channel', async () => {
    const { connect, filename, options } = await room();
    const writer = new LiveEditService({ ...options, bus: undefined }, (await openAuthoringDatabase(filename)).manager);
    const alice = await connect('alice'), bob = await connect('bob');
    await alice.subscribe('a');
    await bob.subscribe('b');
    const move = () => alice.invoke('updateLiveSelection', { subscriptionId: 'a', selection });
    await move();
    await vi.waitFor(() => expect(bob.notices.at(-1)).toMatchObject({ peers: [selection] }));
    await writer.applyEdit(edit, admin);
    await expect(move()).resolves.toEqual({ success: false, conflict: true });
    await vi.waitFor(() => expect(bob.notices.at(-1)).toEqual(empty));
    expect(bob.notices).toContainEqual({ subscriptionId: 'b', type: 'changed' });
  });

  it('suppresses late position checks and revalidates the receiving session without waiting for a write', async () => {
    const { live, connect, revoked } = await room();
    const alice = await connect('alice'), bob = await connect('bob');
    await alice.subscribe('a');
    await bob.subscribe('b');
    const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    vi.spyOn(live, 'getDocumentVersion').mockImplementationOnce(async () => {
      started.resolve();
      await resume.promise;
      return selection;
    });
    const late = alice.invoke('updateLiveSelection', { subscriptionId: 'a', selection });
    await started.promise;
    await alice.invoke('updateLiveSelection', { subscriptionId: 'a', selection: null });
    resume.resolve();
    await late;
    const carol = await connect('carol');
    await carol.subscribe('c');
    revoked.add('bob');
    await carol.invoke('updateLiveSelection', { subscriptionId: 'c', selection });
    await vi.waitFor(() => expect(bob.notices).toEqual([{ subscriptionId: 'b', type: 'denied' }]));
    await vi.waitFor(() => expect(alice.notices.at(-1)).toMatchObject({ peers: [selection] }));
    expect(carol.notices).toEqual([]);
  });
});

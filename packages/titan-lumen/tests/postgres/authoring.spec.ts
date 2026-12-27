import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { DockerTestManager, type DockerContainer } from '@omnitron-dev/testing/docker';
import { DatabaseManager, sql, type DatabaseConnection } from '@omnitron-dev/titan-database';
import { MigrationRunner } from '@omnitron-dev/titan-database/migration';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
// Exercise the compiled package entry, including migration and public type exports.
import {
  LiveEditService, lumenAuthoringMigration, lumenCollaborationMigration, lumenRevisionHistoryMigration, lumenDiscussionMigration, lumenSuggestionMigration, lumenNotificationMigration,
  lumenWorkflowMigration, lumenInboxMigration, lumenStageMigration, lumenReminderMigration, lumenEscalationMigration, lumenRouteMigration,
  lumenReviewerLoadMigration, lumenRebalanceMigration,
  type LumenAuthoringDatabase,
} from '@omnitron-dev/titan-lumen';

const author = { userId: 'postgres-qualified-author', roles: ['admin'] };
const hash = (content: string) => createHash('sha256').update(content).digest('hex');
const managers: DatabaseManager[] = [];
let docker: DockerTestManager;
let container: DockerContainer | undefined;
let connection: DatabaseConnection;
let dataDirectory: string | undefined;
const network = 'lumen-authoring-' + randomUUID();

async function connect(options: { coerceBigint?: boolean } = {}) {
  const manager = new DatabaseManager({ connection: { ...connection, ...options } }, createNullLogger());
  managers.push(manager);
  await manager.init();
  return manager;
}

async function closeConnections() {
  const results = await Promise.allSettled(managers.splice(0).map(manager => manager.closeAll()));
  const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
  if (errors.length) throw new AggregateError(errors, 'Unable to close PostgreSQL qualification connections');
}

beforeAll(async () => {
  const root = process.env['LUMEN_POSTGRES_DATA_ROOT'];
  if (!root || !isAbsolute(root)) throw new Error('Set LUMEN_POSTGRES_DATA_ROOT to an existing absolute test storage directory');
  await access(root);
  dataDirectory = await mkdtemp(join(root, 'authoring-'));
  // Explicit lifecycle avoids the global orphan reaper on a shared development host.
  docker = DockerTestManager.getInstance({ cleanup: false, startupTimeout: 60_000 });
  container = await docker.createContainer({
    name: network,
    image: 'postgres:16-alpine',
    ports: { 5432: 'auto' },
    networks: [network],
    volumes: [dataDirectory + ':/var/lib/postgresql/data'],
    resources: { memoryBytes: 512 * 1024 * 1024, cpus: 1, pidsLimit: 128 },
    environment: { POSTGRES_DB: 'lumen_qualification', POSTGRES_USER: 'lumen_test', POSTGRES_PASSWORD: randomUUID() },
    command: ['postgres', '-c', 'shared_buffers=32MB', '-c', 'max_connections=24',
      '-c', 'fsync=on', '-c', 'synchronous_commit=on', '-c', 'full_page_writes=on'],
    healthcheck: { test: ['CMD', 'pg_isready', '-h', '127.0.0.1', '-U', 'lumen_test', '-d', 'lumen_qualification'], interval: '1s', timeout: '3s', retries: 30 },
    waitFor: { healthcheck: true, timeout: 60_000 },
  });
  connection = { dialect: 'postgres', connection: {
    host: container.host, port: container.ports.get(5432)!, database: 'lumen_qualification', user: 'lumen_test',
    password: container.environment['POSTGRES_PASSWORD']!,
  }, pool: { max: 1, acquireTimeoutMillis: 5000, idleTimeoutMillis: 1000 } };
  const manager = await connect();
  await expect(new LiveEditService({ corpusId: 'before-migration' }, manager).getDocument('guide.pdx')).rejects.toThrow('lumen_documents');
  await new MigrationRunner(await manager.getConnection<LumenAuthoringDatabase>(), [
    lumenAuthoringMigration, lumenCollaborationMigration, lumenRevisionHistoryMigration, lumenDiscussionMigration, lumenSuggestionMigration, lumenNotificationMigration,
    lumenWorkflowMigration, lumenInboxMigration, lumenStageMigration, lumenReminderMigration, lumenEscalationMigration, lumenRouteMigration,
    lumenReviewerLoadMigration, lumenRebalanceMigration,
  ], {
    useTransactions: true, enforceChecksums: true,
  }).up();
  await closeConnections();
});

afterEach(closeConnections);
afterAll(async () => {
  try { await closeConnections(); }
  finally {
    try { await docker?.cleanupAll(); }
    finally { if (dataDirectory) await rm(dataDirectory, { recursive: true, force: true }); }
  }
});

describe('durable authoring on real PostgreSQL', () => {
  it('uses the migrated PostgreSQL engine with isolated storage and enforced resource limits', async () => {
    const manager = await connect();
    expect(manager.getDialect()).toBe('postgres');
    const db = await manager.getConnection<LumenAuthoringDatabase>();
    const settings = await sql<{ engine: string; fsync: string; sync: string }>`select version() as engine, current_setting('fsync') as fsync, current_setting('synchronous_commit') as sync`.execute(db);
    expect(settings.rows[0]).toMatchObject({ engine: expect.stringContaining('PostgreSQL 16.'), fsync: 'on', sync: 'on' });
    await new MigrationRunner(db, [lumenAuthoringMigration, lumenCollaborationMigration, lumenRevisionHistoryMigration, lumenDiscussionMigration, lumenSuggestionMigration, lumenNotificationMigration,
      lumenWorkflowMigration, lumenInboxMigration, lumenStageMigration, lumenReminderMigration, lumenEscalationMigration, lumenRouteMigration,
      lumenReviewerLoadMigration, lumenRebalanceMigration,
    ], {
      useTransactions: true, enforceChecksums: true,
    }).up();
    expect(await db.selectFrom('lumen_documents').selectAll().execute()).toEqual([]);
    const inspected = JSON.parse(execFileSync('docker', ['inspect', container!.name], { encoding: 'utf8' }))[0];
    expect(inspected.HostConfig).toMatchObject({ Memory: 512 * 1024 * 1024, NanoCpus: 1_000_000_000, PidsLimit: 128 });
    expect(inspected.HostConfig.PortBindings['5432/tcp']).toMatchObject([{ HostIp: '127.0.0.1' }]);
    expect(Object.keys(inspected.NetworkSettings.Networks)).toEqual([network]);
    expect(inspected.Mounts).toMatchObject([{ Type: 'bind', Source: dataDirectory, Destination: '/var/lib/postgresql/data' }]);
    for (const resources of [{ cpus: 0 }, { cpus: Number.NaN }, { memoryBytes: 1 }, { pidsLimit: -1 }])
      await expect(docker.createContainer({ image: 'postgres:16-alpine', resources })).rejects.toThrow(RangeError);
  });

  it('accepts one proposal once across PostgreSQL sessions and replays its original ACK after another edit', async () => {
    const peers = await Promise.all(Array.from({ length: 4 }, async (_, i) =>
      new LiveEditService({ corpusId: 'review-race' }, await connect({ coerceBigint: i % 2 === 0 }))));
    const notifications = vi.fn();
    for (const service of peers) service.observeLiveEdits(notifications);
    const docId = 'conclusion.md', seed = 'First result', baseHash = hash(seed);
    const proposal = { docId, baseRevision: 0, baseHash, operationId: 'propose', action: 'propose' as const,
      from: 0, to: 5, quote: 'First', patch: 'Final' };
    const acknowledgements = await Promise.all(peers.map(api => api.writeLiveSuggestion(proposal, author, seed)));
    expect(acknowledgements).toEqual(Array(4).fill({ success: true, status: 'open', id: 1, revision: 0, hash: baseHash }));
    const decision = { docId, baseRevision: 0, baseHash, operationId: 'review', action: 'accept' as const, id: 1 };
    const reviewers = peers.map((_, i) => ({ ...author, userId: 'reviewer-' + i }));
    const attempts = await Promise.all(peers.map((api, i) => api.writeLiveSuggestion(decision, reviewers[i]!)));
    const winner = attempts.findIndex(result => result.success);
    expect(attempts.filter(result => !result.success)).toHaveLength(3);
    expect(attempts[winner]).toMatchObject({ id: 1, status: 'accepted', revision: 1, hash: hash('Final result') });
    expect(await peers[1]!.applyEdit({ docId, mode: 'range', from: 0, to: 0, patch: 'A ',
      operationId: 'later', baseHash: hash('Final result'), baseRevision: 1 }, author)).toMatchObject({ revision: 2 });
    expect(await peers[0]!.writeLiveSuggestion(decision, reviewers[winner]!)).toEqual(attempts[winner]);
    expect(await peers[0]!.applyEdit({ docId, mode: 'range', from: 0, to: 5, patch: 'Final',
      operationId: 'review', baseRevision: 0, baseHash }, reviewers[winner]!)).toMatchObject({ success: false, conflict: true });
    expect(await peers[3]!.listLiveSuggestions({ docId }, author)).toMatchObject({ headRevision: 2, suggestions: [
      { status: 'accepted', reviewer: reviewers[winner]!.userId, author: author.userId, acceptedRevision: 1 },
    ] });
    expect(notifications.mock.calls.map(([signal]) => signal.type)).toEqual(['suggestions', 'changed', 'suggestions', 'changed']);
  });

  it('serializes concurrent first discussions, competing replies and document edits under the same head lock', async () => {
    const services = await Promise.all(Array.from({ length: 4 }, async (_, i) =>
      new LiveEditService({ corpusId: 'discussion-race' }, await connect({ coerceBigint: i % 2 === 0 }))));
    const notice = vi.fn();
    for (const live of services) live.observeLiveEdits(notice);
    const docId = 'research.md', source = 'Private draft', patch = 'Private 😀 ';
    const base = { docId, baseRevision: 0, baseHash: hash(source) };
    const create = { ...base, action: 'create' as const, from: 0, to: 7, quote: 'Private',
      operationId: 'first', body: 'Review this passage' };
    const submitted = await Promise.all(services.map(api => api.writeLiveDiscussion(create, author, source)));
    expect(submitted).toEqual(Array(4).fill({ success: true, id: 1, version: 1 }));
    const replies = services.map((_, i) => ({ docId, action: 'reply' as const, id: 1, version: 1,
      operationId: 'answer-' + i, body: 'Answer ' + i }));
    const attempts = await Promise.all(services.map((api, i) => api.writeLiveDiscussion(replies[i]!, author)));
    const winner = attempts.findIndex(result => result.success);
    expect(attempts.filter(result => !result.success)).toHaveLength(3);
    expect(await services[0]!.writeLiveDiscussion(replies[winner]!, author)).toEqual({ success: true, id: 1, version: 2 });
    expect(notice).toHaveBeenCalledTimes(2);
    const moved = await services[0]!.applyEdit({ ...base, patch, mode: 'range', from: 0, to: 0, operationId: 'prefix' }, author);
    expect(await services[1]!.getLiveDiscussion({ docId, id: 1 }, author)).toMatchObject({
      thread: { from: patch.length, to: patch.length + 7, anchorRevision: 1, replyCount: 1, createdAt: expect.any(Number) },
      replies: [{ body: replies[winner]!.body, createdAt: expect.any(Number) }],
    });
    const [opened, reset] = await Promise.all([
      services[2]!.writeLiveDiscussion({ ...create, operationId: 'overlap', baseHash: moved.hash!, baseRevision: 1 }, author),
      services[3]!.applyEdit({ docId, mode: 'replace', patch: source, baseHash: moved.hash!, baseRevision: 1 }, author),
    ]);
    expect(reset.success).toBe(true);
    const { threads } = await services[1]!.listLiveDiscussions({ docId }, author);
    expect(threads).toHaveLength(opened.success ? 2 : 1);
    for (const thread of threads) expect(thread).toMatchObject({ detached: true, from: null, to: null });
  });

  it('numbers reply notifications separately for each recipient across connections and a retried reply', async () => {
    const peers = await Promise.all(Array.from({ length: 4 }, async (_, i) =>
      new LiveEditService({ corpusId: 'notification-race' }, await connect({ coerceBigint: i % 2 === 0 }))));
    const docId = 'comments.md', seed = 'Private draft';
    const alice = { ...author, userId: 'alice' }, bob = { ...author, userId: 'bob' }, carol = { ...author, userId: 'carol' };
    const start = { docId, baseRevision: 0, baseHash: hash(seed), action: 'create' as const,
      operationId: 'note', from: 0, to: 7, quote: 'Private', body: 'Review this' };
    expect(await peers[0]!.writeLiveDiscussion(start, alice, seed)).toMatchObject({ success: true, id: 1 });
    const reply = { docId, action: 'reply' as const, operationId: 'reply', id: 1, version: 1, body: 'Read' };
    const answer = await peers[1]!.writeLiveDiscussion(reply, bob);
    expect(answer).toMatchObject({ success: true, id: 1, version: 2 });
    expect(await peers[2]!.writeLiveDiscussion(reply, bob)).toEqual(answer);
    const inbox = async (actor: typeof alice) => (await peers[3]!.listLiveNotifications({ docId }, actor)).notifications;
    expect(await inbox(alice)).toMatchObject([{ id: 1, threadId: 1, version: 2, kind: 'reply', read: false }]);
    expect(await inbox(bob)).toEqual([]);
    expect(await peers[2]!.markLiveNotificationRead({ docId, id: 1 }, alice)).toEqual({ success: true });
    expect(await peers[0]!.writeLiveDiscussion({ ...reply, version: 2, body: 'Checked' }, carol)).toMatchObject({ version: 3 });
    expect(await inbox(alice)).toMatchObject([
      { id: 2, threadId: 1, version: 3, kind: 'reply', read: false }, { id: 1, version: 2, read: true },
    ]);
    expect(await inbox(bob)).toMatchObject([{ id: 1, threadId: 1, version: 3, kind: 'reply', read: false }]);
    expect(await inbox(carol)).toEqual([]);
    const page = await peers[0]!.listLiveInbox({}, alice);
    expect(page.items).toMatchObject([{ version: 3, read: false }, { version: 2, read: true }]);
    expect(await peers[1]!.markLiveInboxReadThrough({ boundary: page.boundary! }, alice)).toEqual({ updated: 1 });
    expect(await peers[2]!.listLiveInbox({ unreadOnly: true }, alice)).toEqual({ items: [] });
    expect(await inbox(bob)).toMatchObject([{ read: false }]);
  });

  it('serializes authoring, review, withdrawal and publication on the document lock across PostgreSQL sessions', async () => {
    const reviewer = { userId: 'reader', roles: ['reviewer'] }, publisher = { userId: 'press', roles: ['publisher'] };
    const workflow = { authorRoles: ['admin'], reviewerRoles: ['reviewer', 'admin'], publisherRoles: ['publisher'],
      resolveRecipients: () => [reviewer, publisher] };
    const peers = await Promise.all(Array.from({ length: 4 }, async (_, i) =>
      new LiveEditService({ corpusId: 'workflow-race', workflow }, await connect({ coerceBigint: i % 2 === 0 }))));
    const docId = 'proof.md', seed = 'Private 🔬';
    const head = { docId, baseRevision: 0, baseHash: hash(seed) };
    const submit = { ...head, version: 0, action: 'submit' as const, operationId: 'initial' };
    const approve = { ...head, version: 1, action: 'approve' as const, operationId: 'approved' };
    const publish = { ...head, version: 2, action: 'publish' as const, operationId: 'publish' };
    const submitted = await Promise.all(peers.map(peer => peer.writeLiveWorkflow(submit, author, seed)));
    for (const receipt of submitted) expect(receipt).toEqual({ success: true, version: 1, status: 'submitted' });
    expect(await peers[1]!.writeLiveWorkflow(approve, author)).toEqual({ success: false, conflict: true });
    const [approved, blocked] = await Promise.all([
      peers[2]!.writeLiveWorkflow(approve, reviewer),
      peers[3]!.applyEdit({ ...head, patch: 'blocked' }, author),
    ]);
    expect(approved).toMatchObject({ success: true, status: 'approved' });
    expect(blocked).toMatchObject({ success: false, conflict: true, workflowBlocked: true });
    const published = await Promise.all(peers.map(peer => peer.writeLiveWorkflow(publish, publisher)));
    for (const receipt of published) expect(receipt).toEqual({ success: true, version: 3, status: 'published' });
    const edit = await peers[1]!.applyEdit({ ...head, mode: 'replace', patch: 'unapproved' }, author);
    expect(edit).toMatchObject({ success: true, revision: 1 });
    expect(await peers[0]!.writeLiveWorkflow(publish, publisher)).toEqual(published[0]);
    expect(await peers[2]!.getPublishedDocument(docId, author)).toMatchObject({ revision: 0, content: seed });
    expect(await peers[1]!.readCorpus({}, reviewer)).toMatchObject([{ content: seed }]);
    expect((await peers[3]!.listLiveInbox({}, reviewer)).items).toMatchObject([
      { kind: 'workflow', action: 'publish', revision: 0 }, { kind: 'workflow', action: 'submit', revision: 0 },
    ]);
    const next = { docId, baseRevision: 1, baseHash: edit.hash! };
    expect(await peers[2]!.writeLiveWorkflow({ ...next, version: 3, action: 'submit', operationId: 'again' }, author))
      .toMatchObject({ success: true, version: 4 });
    const race = await Promise.all([
      peers[0]!.writeLiveWorkflow({ ...next, version: 4, action: 'withdraw', operationId: 'withdraw' }, author),
      peers[1]!.writeLiveWorkflow({ ...next, version: 4, action: 'approve', operationId: 'approve' }, reviewer),
    ]);
    expect(race.filter(result => result.success)).toHaveLength(1);
    expect((await peers[3]!.listLiveWorkflow({ docId }, publisher)).events.map(event => event.version)).toEqual([5, 4, 3, 2, 1]);
    expect((await peers[2]!.getPublishedDocument(docId, reviewer))!.hash).toBe(head.baseHash);
    const parallel = { ...head, docId: 'concurrent.md' };
    const simultaneous = await Promise.all([
      peers[2]!.writeLiveWorkflow({ ...submit, ...parallel }, author, seed),
      peers[3]!.applyEdit({ ...parallel, patch: 'concurrent' }, author, seed),
    ]);
    expect(simultaneous.filter(result => result.success)).toHaveLength(1);
  });

  it('reserves a shared publication ID for exactly one document among simultaneous PostgreSQL submissions', async () => {
    const reviewer = { userId: 'review', roles: ['reviewer'] };
    const workflow = { authorRoles: ['admin'], reviewerRoles: ['reviewer'], publisherRoles: ['admin'], publicRead: true };
    const peers = await Promise.all(Array.from({ length: 4 }, async (_, i) =>
      new LiveEditService({ corpusId: 'index-race', workflow }, await connect({ coerceBigint: i % 2 === 0 }))));
    const inputs = await Promise.all(peers.map(async (peer, i) => {
      const text = '---\nid: shared\n---\nPaper ' + i;
      const at = { docId: 'paper-' + i + '.md', baseHash: hash(text), baseRevision: 0 };
      expect(await peer.writeLiveWorkflow({ ...at, version: 0, action: 'submit', operationId: 'submit' }, author, text))
        .toMatchObject({ status: 'submitted' });
      expect(await peer.writeLiveWorkflow({ ...at, version: 1, action: 'approve', operationId: 'approve' }, reviewer))
        .toMatchObject({ status: 'approved' });
      return { ...at, version: 2, action: 'publish' as const, operationId: 'publish' };
    }));
    const results = await Promise.all(peers.map((peer, i) => peer.writeLiveWorkflow(inputs[i]!, author)));
    const winner = results.findIndex(r => r.success);
    expect(results.filter(r => r.success)).toHaveLength(1);
    for (const [i, result] of results.entries()) {
      if (!result.success) {
        expect(result).toEqual({ success: false, conflict: true, publicationBlocked: true });
        expect(await peers[i]!.getLiveWorkflow({ docId: inputs[i]!.docId }, author))
          .toMatchObject({ version: 2, status: 'approved' });
      }
    }
    expect(await peers[0]!.readCorpus()).toMatchObject([{ docId: inputs[winner]!.docId, hash: inputs[winner]!.baseHash }]);
  });

  it('serializes reassignment against the original approver and publishes one complete stage chain across connections', async () => {
    const first = { userId: 'math', roles: ['reviewer', 'math'] };
    const alternate = { ...first, userId: 'alternate' }, second = { userId: 'copy', roles: ['reviewer', 'copy'] };
    const accounts = [first, alternate, second];
    const peers = await Promise.all(Array.from({ length: 4 }, async (_, i) =>
      new LiveEditService({ corpusId: 'assignment-race', workflow: {
        authorRoles: ['admin'], reviewerRoles: ['reviewer'], publisherRoles: ['admin'], publicRead: true,
        stages: [{ id: 'proof', label: 'Proof', roles: ['math'] }, { id: 'style', label: 'Style', roles: ['copy'] }],
        resolveReviewers: ({ userIds }) => accounts.filter(user => userIds?.includes(user.userId)),
      } }, await connect({ coerceBigint: i % 2 === 0 }))));
    const docId = 'science.md', seed = 'Article', base = { docId, baseRevision: 0, baseHash: hash(seed) };
    const { reviewPolicy } = (await peers[0]!.getLiveWorkflow({ docId }, author, seed))!;
    expect(reviewPolicy).toMatch(/^[\da-f]{64}$/);
    const submit = { ...base, operationId: 'send', version: 0, action: 'submit' as const,
      reviewerIds: [first.userId, second.userId], reviewPolicy };
    const stale = { ...submit, reviewPolicy: hash('old policy') };
    expect(await peers[0]!.writeLiveWorkflow(stale, author, seed)).toMatchObject({ conflict: true });
    expect(await peers[1]!.getDocument(docId)).toBeUndefined();
    const transfer = { ...base, operationId: 'switch', version: 1, action: 'reassign' as const, reviewerId: alternate.userId, stageId: 'proof' };
    const approve = (version: number) => ({ ...base, operationId: 'accept-' + version, version, action: 'approve' as const });
    const submissions = await Promise.all(peers.map(peer => peer.writeLiveWorkflow(submit, author, seed)));
    for (const result of submissions) expect(result).toMatchObject({ status: 'submitted', version: 1 });
    expect(await peers[1]!.writeLiveWorkflow(stale, author)).toMatchObject({ conflict: true });
    expect((await peers[0]!.listLiveInbox({}, first)).items).toMatchObject([{ action: 'submit', stageLabel: 'Proof' }]);
    const [transferred, decided] = await Promise.all([
      peers[1]!.writeLiveWorkflow(transfer, author),
      peers[2]!.writeLiveWorkflow(approve(1), first),
    ]);
    expect(transferred.success).toBe(!decided.success);
    let version = 2;
    if (transferred.success) {
      expect(await peers[3]!.writeLiveWorkflow(approve(2), first)).toMatchObject({ conflict: true });
      expect(await peers[0]!.writeLiveWorkflow(approve(2), alternate)).toMatchObject({ status: 'submitted' });
      version++;
    }
    const page = await peers[2]!.listLiveInbox({}, second);
    expect(page.items).toMatchObject([{ version, stageLabel: 'Style', action: 'approve' }]);
    expect(await peers[1]!.markLiveInboxReadThrough({ boundary: page.boundary! }, second)).toEqual({ updated: 1 });
    const decisions = await Promise.all(peers.map(peer => peer.writeLiveWorkflow(approve(version), second)));
    for (const result of decisions) expect(result).toEqual({ success: true, status: 'approved', version: version + 1 });
    expect((await peers[2]!.listLiveInbox({}, second)).items[0]).not.toHaveProperty('stageLabel');
    const publish = { ...base, operationId: 'press', version: version + 1, action: 'publish' as const };
    const original = transferred.success ? alternate : first;
    accounts.splice(accounts.indexOf(original), 1);
    expect(await peers[3]!.writeLiveWorkflow(publish, author)).toMatchObject({ conflict: true });
    accounts.push(original);
    expect(await peers[3]!.writeLiveWorkflow(publish, author)).toMatchObject({ status: 'published' });
    expect((await peers[1]!.getPublishedDocument(docId))?.hash).toBe(base.baseHash);
    expect((await peers[2]!.listLiveWorkflow({ docId, limit: 1 }, author)).events[0]?.stages).toMatchObject([
      { reviewerId: transferred.success ? alternate.userId : first.userId, status: 'approved' },
      { reviewerId: second.userId, status: 'approved' },
    ]);
  });

  it('merges parallel votes from one base, stops at quorum and replays each original receipt', async () => {
    const reviewers = Array.from({ length: 8 }, (_, i) => ({ userId: 'peer-' + i, roles: ['peer'] }));
    const peers = await Promise.all(reviewers.map(async (_, i) =>
      new LiveEditService({ corpusId: 'quorum-race', workflow: {
        authorRoles: ['admin'], reviewerRoles: ['peer'], publisherRoles: ['admin'], publicRead: true,
        templates: [{ id: 'journal', label: 'Journal', stages: [
          { id: 'proof', label: 'Proof', roles: ['peer'], reviewers: 8, quorum: 5 },
        ] }],
        resolveReviewers: ({ userIds }) => reviewers.filter(user => userIds?.includes(user.userId)),
      } }, await connect({ coerceBigint: i % 2 === 0 }))));
    const docId = 'journal.md', seed = 'Manuscript', base = { docId, baseRevision: 0, baseHash: hash(seed) };
    const service = peers[0]!;
    const { reviewPolicy } = (await service.getLiveWorkflow({ docId }, author, seed))!;
    expect(await service.writeLiveWorkflow({ ...base, operationId: 'submit', version: 0, action: 'submit',
      reviewerIds: reviewers.map(user => user.userId), templateId: 'journal', reviewPolicy }, author, seed))
      .toMatchObject({ status: 'submitted' });
    const vote = { ...base, operationId: 'decision', action: 'approve' as const, version: 1 };
    const results = await Promise.all(peers.map((peer, i) => peer.writeLiveWorkflow(vote, reviewers[i]!)));
    const accepted = results.filter(result => result.success);
    expect(accepted.map(result => result.version).sort()).toEqual([2, 3, 4, 5, 6]);
    expect(accepted.filter(result => result.status === 'approved')).toHaveLength(1);
    for (const actor of reviewers) {
      const inbox = await service.listLiveInbox({}, actor);
      expect(inbox.items).toMatchObject([{ action: 'submit', version: 1 }]);
      expect(inbox.items[0]).not.toHaveProperty('stageLabel');
    }
    expect(await service.writeLiveWorkflow({ ...base, operationId: 'press', version: 6, action: 'publish' }, author))
      .toMatchObject({ status: 'published' });
    const retry = await Promise.all(peers.map((peer, i) => peer.writeLiveWorkflow(vote, reviewers[i]!)));
    expect(retry).toEqual(results);
    expect((await service.listLiveWorkflow({ docId }, author)).events).toHaveLength(7);
    expect((await peers[2]!.getPublishedDocument(docId))?.hash).toBe(base.baseHash);
  });

  it('delivers a deadline reminder exactly once across PostgreSQL workers', async () => {
    const reviewer = { userId: 'math', roles: ['math'] };
    const peers = await Promise.all([true, false].map(async coerceBigint =>
      new LiveEditService({ corpusId: 'due-race', workflow: {
        authorRoles: ['admin'], reviewerRoles: ['math'], publisherRoles: ['admin'],
        stages: [{ id: 'proof', label: 'Check', roles: ['math'], dueInMs: 60_000, remindBeforeMs: 59_999 }],
        resolveReviewers: () => [reviewer],
      } }, await connect({ coerceBigint }))));
    const docId = 'deadline.md', seed = 'Article';
    const { reviewPolicy } = (await peers[0]!.getLiveWorkflow({ docId }, author, seed))!;
    expect(await peers[0]!.writeLiveWorkflow({ docId, baseRevision: 0, baseHash: hash(seed), operationId: 'send',
      version: 0, action: 'submit', reviewerIds: [reviewer.userId], reviewPolicy }, author, seed))
      .toMatchObject({ status: 'submitted' });
    await new Promise(resolve => setTimeout(resolve, 5));
    const dispatch = () => Promise.all(peers.map(peer => peer.dispatchReviewReminders()));
    expect((await dispatch()).sort()).toEqual([0, 1]);
    expect(await dispatch()).toEqual([0, 0]);
    const inbox = await peers[1]!.listLiveInbox({}, reviewer);
    expect(inbox.items).toMatchObject([
      { reminder: true, stageLabel: 'Check', dueAt: expect.any(Number), version: 1 }, { version: 1 },
    ]);
    expect(inbox.items[0]!.id).not.toEqual(inbox.items[1]!.id);
    expect(await peers[1]!.markLiveInboxReadThrough({ boundary: inbox.items[0]!.id }, reviewer)).toEqual({ updated: 2 });
    expect((await peers[0]!.listLiveInbox({ unreadOnly: true }, reviewer)).items).toEqual([]);
  });

  it('allows one delegate on a concurrent transfer and binds its receipt to that exact account', async () => {
    const people = ['alice', 'bob', 'carol'].map(userId => ({ userId, roles: ['peer'] }));
    const instances = await Promise.all([true, false].map(async coerceBigint =>
      new LiveEditService({ corpusId: 'delegate-race', workflow: {
        authorRoles: ['admin'], reviewerRoles: ['peer'], publisherRoles: ['admin'], allowDelegation: true,
        stages: [{ id: 'proof', label: 'Proof', roles: ['peer'], dueInMs: 60_000 }],
        resolveReviewers: ({ userIds }) => people.filter(person => userIds?.includes(person.userId)),
      } }, await connect({ coerceBigint }))));
    const original = people[0]!, docId = 'delegated.md', seed = '# Proof';
    const base = { docId, baseRevision: 0, baseHash: hash(seed) };
    const { reviewPolicy } = (await instances[0]!.getLiveWorkflow({ docId }, author, seed))!;
    await instances[0]!.writeLiveWorkflow({ ...base, action: 'submit', operationId: 'submit', version: 0,
      reviewPolicy, reviewerIds: [original.userId] }, author, seed);
    const dueAt = (await instances[1]!.getLiveWorkflow({ docId }, original))!.stages![0]!.dueAt;
    const commands = people.slice(1).map(to => ({ ...base, version: 1, action: 'delegate' as const,
      stageId: 'proof', reviewerId: to.userId, note: 'Leave', operationId: 'delegate' }));
    const results = await Promise.all(instances.map((live, i) => live.writeLiveWorkflow(commands[i]!, original)));
    expect(results.filter(r => r.success)).toEqual([{ success: true, status: 'submitted', version: 2 }]);
    const index = results.findIndex(r => r.success);
    const winner = people[index + 1]!, other = instances[1 - index]!;
    expect(await other.writeLiveWorkflow(commands[index]!, original)).toEqual(results[index]);
    expect(await other.writeLiveWorkflow(commands[1 - index]!, original)).toEqual({ success: false, conflict: true });
    expect((await other.listLiveInbox({}, winner)).items).toMatchObject([{ action: 'delegate', stageLabel: 'Proof', dueAt }]);
    expect((await other.listLiveInbox({}, people[2 - index]!)).items).toHaveLength(0);
    const vote = { ...base, action: 'approve' as const, version: 2, operationId: 'vote' };
    expect(await other.writeLiveWorkflow(vote, original)).toMatchObject({ conflict: true });
    expect(await other.writeLiveWorkflow(vote, winner)).toMatchObject({ status: 'approved' });
    expect((await other.listLiveWorkflow({ docId }, author)).events).toHaveLength(3);
  });

  it('serializes one escalation from two workers without a prior reminder or a duplicate delivery', async () => {
    const people = ['first', 'second', 'third'].map(userId => ({ userId, roles: ['peer'] }));
    const peers = await Promise.all([true, false].map(async coerceBigint =>
      new LiveEditService({ corpusId: 'overdue-race', workflow: {
        authorRoles: ['admin'], reviewerRoles: ['peer'], publisherRoles: ['admin'],
        stages: [{ id: 'proof', label: 'Evidence', roles: ['peer'], reviewers: 3, quorum: 2, dueInMs: 1, escalateAfterMs: 0 }],
        resolveReviewers: ({ userIds }) => people.filter(person => userIds?.includes(person.userId)),
        resolveEscalations: ({ submittedBy }) => [{ userId: submittedBy, roles: ['admin'] }],
      } }, await connect({ coerceBigint }))));
    const docId = 'overdue.md', seed = 'Article';
    const { reviewPolicy } = (await peers[0]!.getLiveWorkflow({ docId }, author, seed))!;
    expect(await peers[0]!.writeLiveWorkflow({ docId, baseRevision: 0, baseHash: hash(seed), operationId: 'send',
      version: 0, action: 'submit', reviewerIds: people.map(actor => actor.userId), reviewPolicy }, author, seed))
      .toMatchObject({ status: 'submitted' });
    await new Promise(resolve => setTimeout(resolve, 5));
    const dispatch = () => Promise.all(peers.map(peer => peer.dispatchReviewReminders()));
    expect((await dispatch()).sort()).toEqual([0, 1]);
    expect(await dispatch()).toEqual([0, 0]);
    const inbox = await peers[1]!.listLiveInbox({}, author);
    expect(inbox.items).toMatchObject([{ kind: 'workflow', escalation: true, stageLabel: 'Evidence',
      dueAt: expect.any(Number), pendingVotes: 2 }]);
    expect(await peers[1]!.markLiveInboxReadThrough({ boundary: inbox.items[0]!.id }, author)).toEqual({ updated: 1 });
    expect((await peers[0]!.listLiveInbox({ unreadOnly: true }, author)).items).toEqual([]);
  });

  it('serializes a corpus route catalogue across documents and recovers its receipt on a fresh connection', async () => {
    const configure = async () => new LiveEditService({ corpusId: 'route-race', workflow: {
      authorRoles: ['admin'], reviewerRoles: ['peer'], publisherRoles: ['admin'], routeDesigner: { roles: ['admin'] },
      templates: [{ id: 'short', label: 'Brief', stages: [{ id: 'check', label: 'Check', roles: ['peer'] }] }],
      resolveReviewers: () => [],
    } }, await connect());
    const peers = await Promise.all([configure(), configure()]);
    const seed = 'Manuscript';
    const requests = await Promise.all(peers.map(async (live, i) => {
      const docId = 'paper-' + i + '.md';
      const state = (await live.getLiveWorkflow({ docId }, author, seed))!;
      return { docId, expectedVersion: state.designer!.version,
        template: { id: 'new-' + i, label: 'New ' + i, stages: [{ id: 'proof', label: 'Proof', roles: ['peer'] }] } };
    }));
    expect(requests[0]!.expectedVersion).toBe(requests[1]!.expectedVersion);
    const results = await Promise.all(peers.map((live, i) => live.createLiveReviewTemplate(requests[i]!, author, seed)));
    expect(results.filter(item => item.success)).toHaveLength(1);
    const index = results.findIndex(item => item.success);
    expect(results[1 - index]).toEqual({ success: false, conflict: true });
    await closeConnections();
    const fresh = await configure(), request = requests[index]!;
    expect(await fresh.createLiveReviewTemplate(request, author, seed)).toEqual({ success: true, templateId: request.template.id });
    const current = (await fresh.getLiveWorkflow({ docId: 'another.md' }, author, seed))!;
    expect(current.designer!.version).not.toBe(request.expectedVersion);
    expect(current.templates?.map(t => t.id)).toEqual(['short', request.template.id]);
  });

  it('filters a retired route by submission time across PostgreSQL connections', async () => {
    const corpusId = 'overview-period', docId = 'report.md', source = '# Quarterly report';
    const peer = { userId: 'reviewer-1', roles: ['peer'] };
    const policy = { authorRoles: ['admin'], reviewerRoles: ['peer'], publisherRoles: ['admin'] };
    const writer = new LiveEditService({ corpusId, workflow: { ...policy,
      templates: [{ id: 'retired', label: 'Old route', stages: [{ id: 'math', label: 'Proof', roles: ['peer'] }] }],
      resolveReviewers: () => [peer],
    } }, await connect());
    const observer = new LiveEditService({ corpusId, workflow: policy }, await connect({ coerceBigint: false }));
    const base = { docId, baseHash: hash(source), baseRevision: 0 };
    const { reviewPolicy } = (await writer.getLiveWorkflow({ docId }, author, source))!;
    expect(await writer.writeLiveWorkflow({ ...base, version: 0, operationId: 'open', action: 'submit', templateId: 'retired',
      reviewPolicy, reviewerIds: [peer.userId] }, author, source)).toMatchObject({ success: true });
    const from = (await writer.listLiveWorkflow({ docId }, author)).events[0]!.createdAt;
    expect(await writer.writeLiveWorkflow({ ...base, version: 1, operationId: 'stop', action: 'withdraw' }, author))
      .toMatchObject({ success: true });
    expect(await observer.writeLiveWorkflow({ ...base, version: 2, operationId: 'new', action: 'submit' }, author))
      .toMatchObject({ success: true });
    expect(await observer.getLiveReviewOverview({ templateId: 'retired', from, until: from + 1 }, author)).toMatchObject({
      documents: 1, reviewedDocuments: 1, rounds: 1, active: 0, withdrawn: 1, fixed: true,
      templates: [{ id: 'retired', label: 'Old route' }], moreTemplates: false,
    });
    expect(await writer.getLiveReviewOverview({ templateId: 'retired', until: from }, author)).toMatchObject({
      rounds: 0, reviewedDocuments: 0, documents: 1,
    });
    expect(await observer.getLiveReviewOverview({ templateId: null }, author)).toMatchObject({ active: 1, withdrawn: 0 });
    const bounds = [from - 1, from, from + 1];
    expect(await observer.getLiveReviewOverview({ templateId: 'retired', boundaries: bounds,
      compare: { from, until: from + 1, boundaries: bounds.slice(1) } }, author)).toMatchObject({
      documents: 1, reviewedDocuments: 1, rounds: 1, active: 0, withdrawn: 1,
      trend: [{ rounds: 0, reviewedDocuments: 0 }, { rounds: 1, reviewedDocuments: 1, withdrawn: 1 }],
      comparison: { reviewedDocuments: 1, withdrawn: 1, active: 0 },
      comparisonTrend: [{ from, until: from + 1, withdrawn: 1 }],
    });
    const both = await observer.getLiveReviewOverview({ compare: { from: 0, until: Date.now() + 60_000 } }, author);
    expect(both.comparison).toMatchObject({ reviewedDocuments: 1, rounds: 2, active: 1, withdrawn: 1 });
  });

  it('rebalances a due review exactly once on independent workers and preserves its deadline', async () => {
    const scheduler = { userId: 'review-scheduler', roles: ['admin'] };
    const first = { userId: 'initial-expert', roles: ['reviewer'], available: true };
    const alternate = { userId: 'another-expert', roles: ['reviewer'], maxOpenReviews: 1 };
    const peers = await Promise.all([0, 1].map(async () =>
      new LiveEditService({ corpusId: 'reviewer-balance', workflow: {
        authorRoles: ['admin'], reviewerRoles: ['reviewer'], publisherRoles: ['press'],
        stages: [{ id: 'proof', label: 'Proof', roles: ['reviewer'], dueInMs: 60_000 }],
        rebalance: { actorId: scheduler.userId, intervalMs: 1_000, resolveActor: () => scheduler },
        resolveReviewers: ({ userIds }) => [first, alternate].filter(a => !userIds || userIds.includes(a.userId)),
      } }, await connect())));
    const docId = 'balance.md', source = '# Scheduled work';
    const live = peers[0]!;
    const { reviewPolicy } = (await live.getLiveWorkflow({ docId }, author, source))!;
    expect(await live.writeLiveWorkflow({ docId, version: 0, baseRevision: 0, baseHash: hash(source),
      reviewPolicy, reviewerIds: [first.userId], action: 'submit', operationId: 'assign' }, author, source))
      .toMatchObject({ success: true });
    const deadline = (await live.getLiveWorkflow({ docId }, author))!.stages![0]!.dueAt!;
    first.available = false;
    await new Promise(resolve => setTimeout(resolve, 1_100));
    expect((await Promise.all(peers.map(peer => peer.rebalanceReviews()))).sort()).toEqual([0, 1]);
    expect(await Promise.all(peers.map(peer => peer.rebalanceReviews()))).toEqual([0, 0]);
    const current = await peers[1]!.getLiveWorkflow({ docId }, author);
    expect(current).toMatchObject({ version: 2, status: 'submitted',
      stages: [{ reviewerId: alternate.userId, dueAt: deadline, status: 'current' }] });
    const history = await live.listLiveWorkflow({ docId }, author);
    expect(history.events).toMatchObject([{ action: 'reassign', author: scheduler.userId }, { action: 'submit' }]);
    expect((await peers[1]!.listLiveInbox({}, alternate)).items).toMatchObject([{ version: 2, stageLabel: 'Proof' }]);
  });

  it('reserves the last reviewer slot across documents on independent connections', async () => {
    const actor = { userId: 'shared-expert', roles: ['reviewer'], maxOpenReviews: 1 };
    const peers = await Promise.all([0, 1].map(async () =>
      new LiveEditService({ corpusId: 'reviewer-capacity', workflow: {
        authorRoles: ['admin'], reviewerRoles: ['reviewer'], publisherRoles: ['press'],
        stages: [{ id: 'proof', label: 'Proof', roles: ['reviewer'] }], resolveReviewers: () => [actor],
      } }, await connect())));
    const source = '# Concurrent reviews';
    const commands = await Promise.all(peers.map(async (live, index) => {
      const docId = 'review-cap-' + index + '.md';
      const state = (await live.getLiveWorkflow({ docId }, author, source))!;
      const selection = { docId, version: 0, baseRevision: 0, baseHash: hash(source), reviewPolicy: state.reviewPolicy! };
      expect(await live.suggestLiveReviewers(selection, author, source)).toEqual({ success: true, reviewerIds: [actor.userId] });
      return { ...selection, action: 'submit' as const, operationId: 'submit-' + index, reviewerIds: [actor.userId] };
    }));
    const results = await Promise.all(peers.map((live, index) => live.writeLiveWorkflow(commands[index]!, author, source)));
    expect(results.filter(result => result.success)).toHaveLength(1);
    const winner = results.findIndex(result => result.success), loser = 1 - winner;
    expect(results[loser]).toEqual({ success: false, conflict: true });
    expect((await peers[loser]!.listLiveInbox({}, actor)).items).toHaveLength(1);
    expect(await peers[winner]!.writeLiveWorkflow({ docId: commands[winner]!.docId, version: 1, baseRevision: 0,
      baseHash: hash(source), action: 'withdraw', operationId: 'drop' }, author)).toMatchObject({ success: true });
    expect(await peers[loser]!.writeLiveWorkflow(commands[loser]!, author, source)).toMatchObject({ success: true });
  });

  it('rechecks the saved source when an edit changes the selected branch during directory lookup', async () => {
    const seed = 'A note', revised = 'Check $x$';
    const proof = { userId: 'proof', roles: ['peer', 'proof'] };
    const copy = { userId: 'copy', roles: ['peer', 'copy'] };
    const docId = 'conditional.md';
    const base = { docId, baseRevision: 0, baseHash: hash(seed) };
    const options = { corpusId: 'conditional-workflow', workflow: {
      authorRoles: ['admin'], reviewerRoles: ['peer'], publisherRoles: ['admin'],
      templates: [{ id: 'report', label: 'Report', stages: [{ id: 'proof', label: 'Proof', roles: ['proof'] }],
        branch: { when: { metric: 'formulaCount' as const, atLeast: 1 },
          matchedBranch: { when: { metric: 'sourceLength' as const, atLeast: 7 },
            otherwise: [{ id: 'index', label: 'Index', roles: ['copy'] }] },
          otherwise: [{ id: 'copy', label: 'Copy', roles: ['copy'] }] } }],
      resolveReviewers: ({ userIds }: { userIds?: readonly string[] }) =>
        [proof, copy].filter(c => !userIds || userIds.includes(c.userId)),
    } };
    const writer = new LiveEditService(options, await connect());
    const delayed = new LiveEditService({ ...options, workflow: { ...options.workflow, resolveReviewers: async input => {
      expect(await writer.applyEdit({ ...base, mode: 'replace', patch: revised }, author, seed)).toMatchObject({ revision: 1 });
      return options.workflow.resolveReviewers(input);
    } } }, await connect());
    const snapshot = (await delayed.getLiveWorkflow({ docId }, author, seed))!;
    expect(snapshot.branch?.selected).toBe('otherwise');
    const request = { ...base, action: 'submit' as const, operationId: 'send', version: 0, templateId: 'report',
      reviewPolicy: snapshot.reviewPolicy, reviewerIds: [copy.userId] };
    expect(await delayed.writeLiveWorkflow(request, author, seed)).toEqual({ success: false, conflict: true });
    expect((await writer.listLiveWorkflow({ docId }, author)).events).toEqual([]);
    expect((await writer.listLiveInbox({}, copy)).items).toEqual([]);
    const fresh = { ...request, baseRevision: 1, baseHash: hash(revised) };
    expect(await writer.writeLiveWorkflow(fresh, author)).toEqual({ success: false, conflict: true });
    const selected = { ...fresh, reviewerIds: [proof.userId] };
    expect(await writer.writeLiveWorkflow(selected, author)).toMatchObject({ success: true, version: 1 });
    const resumed = new LiveEditService(options, await connect({ coerceBigint: false }));
    expect(await resumed.writeLiveWorkflow(selected, author)).toMatchObject({ success: true, version: 1 });
    expect((await resumed.listLiveWorkflow({ docId }, proof)).events).toMatchObject([{
      revision: 1, hash: hash(revised), branch: { selected: 'primary', actual: 1,
        next: { selected: 'primary', actual: revised.length } }, stages: [{ id: 'proof' }],
    }]);
  });

  it('lets one independent connection win first ownership and each subsequent revision CAS', async () => {
    const peers = await Promise.all(Array.from({ length: 8 }, () => connect()));
    const pids = await Promise.all(peers.map(async manager => (await sql<{ pid: number }>`select pg_backend_pid() as pid`
      .execute(await manager.getConnection())).rows[0]!.pid));
    expect(new Set(pids).size).toBe(8);
    const services = peers.map(manager => new LiveEditService({ corpusId: 'connection-race' }, manager));
    const events = services.map(service => { const event = vi.fn(); service.on('live-edit', event); return event; });
    const seed = '# Initial source\nOriginal disk seed.';
    const initial = await Promise.all(services.map((service, index) => service.applyEdit({
      docId: 'race.pdx', patch: 'claim ' + index, baseRevision: 0, baseHash: hash(seed),
    }, author, seed)));
    expect(initial.filter(result => result.success)).toHaveLength(1);
    expect(initial.filter(result => result.conflict)).toHaveLength(7);
    const first = initial.find(result => result.success)!;
    const edits = await Promise.all(services.map((service, index) => service.applyEdit({
      docId: 'race.pdx', patch: 'edit ' + index, baseRevision: 1, baseHash: first.hash!,
    }, author, 'A later filesystem version')));
    expect(edits.filter(result => result.success)).toHaveLength(1);
    expect(edits.filter(result => result.conflict)).toHaveLength(7);
    for (const [index, event] of events.entries())
      expect(event).toHaveBeenCalledTimes(Number(initial[index]!.success) + Number(edits[index]!.success));
    const current = await services[0]!.getDocument('race.pdx');
    expect(current).toMatchObject({ revision: 2, hash: edits.find(result => result.success)!.hash, origin: 'disk', seedHash: hash(seed) });
    expect((await services[0]!.getHistory('race.pdx', author)).map(version => version.revision)).toEqual([2, 1, 0]);
  });

  it('returns the original range acknowledgement to concurrent writers on independent connections', async () => {
    const services = (await Promise.all([connect(), connect()]))
      .map(manager => new LiveEditService({ corpusId: 'range-replay' }, manager));
    const events = vi.fn();
    for (const service of services) service.on('live-edit', events);
    const docId = 'shared.md';
    const first = { docId, baseRevision: 0, baseHash: hash(''), mode: 'range' as const,
      operationId: 'first', from: 0, to: 0, patch: 'draft' };
    const second = { ...first, baseRevision: 1, baseHash: hash('draft'), to: 5, operationId: 'second', patch: 'revision' };
    for (const edit of [first, second]) {
      const results = await Promise.all(services.map(service => service.applyEdit(edit, author)));
      expect(results[0]).toEqual({ success: true, revision: edit.baseRevision + 1, content: edit.patch, hash: hash(edit.patch) });
      expect(results[1]).toEqual(results[0]);
    }
    expect(events).toHaveBeenCalledTimes(2);
    expect(await services[0]!.readLiveEdits({ docId, afterRevision: 0, afterHash: hash('') }, author))
      .toMatchObject({ changes: [{ revision: 1, patch: 'draft' }, { revision: 2, patch: 'revision' }], more: false });
  });

  it('restores one source exactly once across PostgreSQL connections and bigint modes', async () => {
    const options = { corpusId: 'restore' };
    const left = new LiveEditService(options, await connect({ coerceBigint: false }));
    const right = new LiveEditService(options, await connect({ coerceBigint: true }));
    const docId = 'restore.md', seed = '# Initial 🌍\r\nSource';
    const head = await left.applyEdit({ docId, patch: 'new', mode: 'replace', baseRevision: 0, baseHash: hash(seed) }, author, seed);
    const input = { docId, revision: 0, hash: hash(seed), baseRevision: 1, baseHash: head.hash!, operationId: 'receipt' };
    const notified = vi.fn();
    left.observeLiveEdits(notified);
    right.observeLiveEdits(notified);
    const [a, b] = await Promise.all([left.restoreLiveRevision(input, author), right.restoreLiveRevision(input, author)]);
    expect(a).toEqual({ success: true, revision: 2, hash: hash(seed), content: seed });
    expect(b).toEqual(a);
    expect(notified).toHaveBeenCalledOnce();
    expect((await left.listLiveRevisions({ docId, limit: 1 }, author)).revisions[0])
      .toMatchObject({ revision: 2, restoredFrom: 0, byteLength: Buffer.byteLength(seed) });
    expect(await right.getLiveRevision({ docId, revision: 2 }, author)).toMatchObject({ restoredFrom: 0, content: seed });
  });

  it('rolls back both tables and sends no event when a deferred constraint rejects COMMIT', async () => {
    const manager = await connect();
    const live = new LiveEditService({ corpusId: 'commit-failure' }, manager);
    const first = await live.applyEdit({ docId: 'commit.pdx', patch: 'committed seed', baseRevision: 0, baseHash: hash('') }, author);
    const db = await manager.getConnection<LumenAuthoringDatabase>();
    await sql.raw('CREATE TABLE commit_parent (id integer PRIMARY KEY)').execute(db);
    await sql.raw('CREATE TABLE commit_child (parent integer REFERENCES commit_parent(id) DEFERRABLE INITIALLY DEFERRED)').execute(db);
    await sql.raw(`CREATE FUNCTION fail_lumen_commit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.corpus = 'commit-failure' AND NEW.revision = 2 THEN INSERT INTO commit_child VALUES (999); END IF; RETURN NEW; END $$`).execute(db);
    await sql.raw('CREATE TRIGGER fail_commit AFTER INSERT ON lumen_document_revisions FOR EACH ROW EXECUTE FUNCTION fail_lumen_commit()').execute(db);
    const event = vi.fn(); live.on('live-edit', event);
    const payload = { docId: 'commit.pdx', patch: 'uncommitted edit', baseRevision: 1, baseHash: first.hash! };
    await expect(live.applyEdit(payload, author)).rejects.toMatchObject({ code: '23503' });
    expect(event).not.toHaveBeenCalled();
    expect(await live.getDocument('commit.pdx')).toMatchObject({ revision: 1, content: 'committed seed', hash: first.hash });
    expect((await live.getHistory('commit.pdx', author)).map(version => version.revision)).toEqual([1, 0]);
    expect((await sql`select * from commit_child`.execute(db)).rows).toEqual([]);
    await sql.raw('DROP TRIGGER fail_commit ON lumen_document_revisions').execute(db);
    expect(await live.applyEdit(payload, author)).toMatchObject({ success: true, revision: 2 });
    expect(event).toHaveBeenCalledTimes(1);
  });

  it('retries an aborted PostgreSQL transaction through Kysera without publishing the failed attempt', async () => {
    const manager = await connect();
    const live = new LiveEditService({ corpusId: 'serialization-retry' }, manager);
    const db = await manager.getConnection<LumenAuthoringDatabase>();
    await sql.raw('CREATE SEQUENCE serialization_attempt').execute(db);
    await sql.raw(`CREATE FUNCTION abort_lumen_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.corpus = 'serialization-retry' AND NEW.revision = 1 AND nextval('serialization_attempt') = 1 THEN
        RAISE EXCEPTION 'transaction retry qualification' USING ERRCODE = '40001'; END IF; RETURN NEW; END $$`).execute(db);
    await sql.raw('CREATE TRIGGER abort_attempt AFTER INSERT ON lumen_document_revisions FOR EACH ROW EXECUTE FUNCTION abort_lumen_attempt()').execute(db);
    const event = vi.fn(); live.on('live-edit', event);
    const result = await live.applyEdit({ docId: 'retry.pdx', patch: 'one committed version', baseRevision: 0, baseHash: hash('') }, author);
    expect(result).toMatchObject({ success: true, revision: 1 });
    expect(event).toHaveBeenCalledTimes(1);
    expect(Number((await sql<{ last_value: number | string }>`select last_value from serialization_attempt`.execute(db)).rows[0]?.last_value)).toBe(2);
    expect((await live.getHistory('retry.pdx', author)).map(version => version.revision)).toEqual([1, 0]);
    await sql.raw('DROP TRIGGER abort_attempt ON lumen_document_revisions').execute(db);
  });

  it('rolls up current and historical reviews on two PostgreSQL connections without identifying authors', async () => {
    const options = { corpusId: 'editorial-overview', workflow: {
      authorRoles: ['admin'], reviewerRoles: ['peer'], publisherRoles: ['admin'],
    } };
    const writer = new LiveEditService(options, await connect());
    const observer = new LiveEditService(options, await connect({ coerceBigint: false }));
    for (const docId of ['first.md', 'second.md']) {
      const base = { docId, baseHash: hash(docId), baseRevision: 0 };
      expect(await writer.writeLiveWorkflow({ ...base, version: 0, operationId: 'start', action: 'submit' },
        author, docId)).toMatchObject({ success: true });
      if (docId === 'second.md') continue;
      expect(await writer.writeLiveWorkflow({ ...base, version: 1, operationId: 'back', action: 'withdraw' },
        author)).toMatchObject({ success: true });
      expect(await writer.applyEdit({ ...base, mode: 'replace', patch: 'Updated' }, author)).toMatchObject({ success: true });
    }
    const view = await observer.getLiveReviewOverview({}, author);
    expect(view).toMatchObject({ documents: 2, reviewedDocuments: 2, active: 1, withdrawn: 1, pendingVotes: 1 });
    expect(JSON.stringify(view)).not.toMatch(/first\.md|second\.md|postgres-qualified-author/);
    const first = await observer.getLiveReviewOverview({ details: { limit: 1 } }, author);
    expect(first.details).toMatchObject({
      total: 2, next: expect.any(String),
      items: [{ docId: 'first.md', headRevision: 1, latest: { revision: 0, version: 2, action: 'withdraw' } }],
    });
    const next = { details: { after: first.details!.next } };
    const second = await writer.getLiveReviewOverview(next, author);
    expect(second.details).toMatchObject({ total: 2, items: [{ docId: 'second.md', active: 1, pendingVotes: 1 }] });
    expect(second.details?.next).toBeUndefined();
    expect(await writer.writeLiveWorkflow({ docId: 'second.md', baseHash: hash('second.md'), baseRevision: 0,
      version: 1, operationId: 'back', action: 'withdraw' }, author)).toMatchObject({ success: true });
    await expect(observer.getLiveReviewOverview(next, author)).rejects.toMatchObject({ code: 409 });
  });

  it('preserves source hash, history and exact Unicode after reopening the PostgreSQL server', async () => {
    const manager = await connect();
    const options = { corpusId: 'restart' };
    const live = new LiveEditService(options, manager);
    const source = '# Исходный документ\nα → β';
    const first = await live.applyEdit({ docId: 'guide.pdx', patch: 'Первая правка.', baseRevision: 0, baseHash: hash(source) }, author, source);
    const second = await live.applyEdit({ docId: 'guide.pdx', patch: '  Последняя строка.  ', baseRevision: 1, baseHash: first.hash! }, author);
    await closeConnections();
    execFileSync('docker', ['restart', '--time', '5', container!.name], { timeout: 30_000, stdio: 'ignore' });
    const deadline = Date.now() + 30_000;
    while (!await container!.isHealthy()) {
      if (Date.now() >= deadline) throw new Error('The isolated PostgreSQL server did not become healthy after restart');
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    const reopened = new LiveEditService(options, await connect({ coerceBigint: false }));
    expect(await reopened.getDocument('guide.pdx')).toMatchObject({ content: second.content, revision: 2, hash: hash(second.content!), seedHash: hash(source), origin: 'disk' });
    expect((await reopened.getHistory('guide.pdx', author)).map(version => [version.revision, version.content, version.hash])).toEqual([
      [2, second.content, hash(second.content!)], [1, first.content, hash(first.content!)], [0, source, hash(source)],
    ]);
    expect(await reopened.applyEdit({ docId: 'guide.pdx', patch: 'stale', baseRevision: 1, baseHash: first.hash! }, author)).toMatchObject({ success: false, conflict: true, revision: 2 });
  });
});

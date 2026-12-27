import { describe, expect, it } from 'vitest';
import { sql } from '@omnitron-dev/titan-database';
import { LiveEditService, type LiveWorkflowAction, type LumenAuthoringDatabase } from '../src/index.js';
import { admin, createAuthoringFixture, hash, openAuthoringDatabase } from './authoring-fixture.js';
import { asUser, createLumenFixture } from './netron-fixture.js';

const editor = { userId: 'verified-editor', roles: ['staff'] };
const workflow = { authorRoles: ['staff'], reviewerRoles: ['admin'], publisherRoles: ['admin'], publicRead: true };
const conflict = { success: false, conflict: true, publicationBlocked: true };
const theorem = (id: string) => ':::theorem{id="' + id + '"}\nStatement.\n:::';
const identified = (id: string, body: string) => '---\nid: ' + id + '\n---\n' + body;

function operation(docId: string, text: string, action: LiveWorkflowAction, version: number, baseRevision = 0) {
  return { docId, baseRevision, baseHash: hash(text), version, action, operationId: action + '-' + version };
}
async function approve(live: LiveEditService, docId: string, text: string, version = 0, revision = 0) {
  expect(await live.writeLiveWorkflow(operation(docId, text, 'submit', version, revision), editor, text))
    .toMatchObject({ success: true, status: 'submitted' });
  expect(await live.writeLiveWorkflow(operation(docId, text, 'approve', version + 1, revision), admin))
    .toMatchObject({ success: true, status: 'approved' });
  return operation(docId, text, 'publish', version + 2, revision);
}

describe('atomic publication index', () => {
  it('serializes concurrent publications on different documents claiming the same searchable ID', async () => {
    const { live, filename, options } = await createAuthoringFixture({ workflow });
    const { manager } = await openAuthoringDatabase(filename, false);
    const other = new LiveEditService(options, manager);
    const a = identified('common', 'Needle A'), b = identified('common', 'Needle B');
    const first = await approve(live, 'a.md', a), second = await approve(other, 'b.md', b);
    const pair = await Promise.all([live.writeLiveWorkflow(first, admin), other.writeLiveWorkflow(second, admin)]);
    expect(pair).toEqual(expect.arrayContaining([{ success: true, status: 'published', version: 3 }, conflict]));
    const winner = pair[0]!.success ? first : second;
    const loser = pair[0]!.success ? second : first;
    expect(await live.writeLiveWorkflow(winner, admin)).toMatchObject({ success: true, version: 3 });
    expect(await live.getLiveWorkflow({ docId: loser.docId }, admin)).toMatchObject({ status: 'approved', version: 2 });
    expect((await live.listLiveWorkflow({ docId: loser.docId }, admin)).events.map(e => e.action)).toEqual(['approve', 'submit']);
    const service = createLumenFixture({}, {}, live);
    const reader = await asUser(service);
    expect(await reader.search('Needle')).toMatchObject([{ documentId: 'common', path: winner.docId }]);
    expect(await reader.getPublishedDocument(loser.docId)).toBeNull();
    const isolated = new LiveEditService({ ...options, corpusId: 'another' }, manager);
    expect(await isolated.writeLiveWorkflow(await approve(isolated, 'a.md', a), admin)).toMatchObject({ success: true });
  });

  it('prevents frontmatter and path collisions, isolates graph IDs and keeps the old version on a failed replacement', async () => {
    const { live, manager } = await createAuthoringFixture({ workflow });
    const a = identified('same', theorem('same')), b = theorem('other');
    expect(await live.writeLiveWorkflow(await approve(live, 'a.md', a), admin)).toMatchObject({ success: true });
    expect(await live.writeLiveWorkflow(await approve(live, 'b.md', b), admin)).toMatchObject({ success: true });
    const collision = await approve(live, 'c.md', identified('b.md', 'Colliding fallback'));
    expect(await live.writeLiveWorkflow(collision, admin)).toEqual(conflict);
    const duplicate = identified('third', theorem('same'));
    const edit = await live.applyEdit({ docId: 'b.md', mode: 'replace', baseRevision: 0, baseHash: hash(b), patch: duplicate }, editor);
    expect(edit).toMatchObject({ success: true, revision: 1 });
    const blocked = await approve(live, 'b.md', duplicate, 3, 1);
    expect(await live.writeLiveWorkflow(blocked, admin)).toEqual(conflict);
    const service = createLumenFixture({}, {}, live);
    expect(await service.getDocument('b.md')).toBe(b);
    expect((await service.getTheoremGraph()).nodes.map(row => row.id)).toEqual(['same', 'other']);

    const renamed = identified('renamed', theorem('proof-target'));
    expect(await live.applyEdit({ docId: 'a.md', mode: 'replace', baseRevision: 0, baseHash: hash(a), patch: renamed }, editor))
      .toMatchObject({ success: true });
    const replace = await approve(live, 'a.md', renamed, 3, 1);
    const db = await manager.getConnection<LumenAuthoringDatabase>();
    await sql`create trigger fail_publication before insert on lumen_publication_ids begin select raise(abort, 'no insert'); end`.execute(db);
    await expect(live.writeLiveWorkflow(replace, admin)).rejects.toThrow('no insert');
    await sql`drop trigger fail_publication`.execute(db);
    expect(await service.getDocument('a.md')).toBe(a);
    expect(await live.writeLiveWorkflow(blocked, admin)).toEqual(conflict);
    expect(await live.writeLiveWorkflow(replace, admin)).toMatchObject({ success: true });
    expect(await live.writeLiveWorkflow(blocked, admin)).toMatchObject({ success: true });
    expect((await service.getTheoremGraph()).nodes.map(row => row.id)).toEqual(['proof-target', 'same']);
    expect(await live.writeLiveWorkflow(collision, admin)).toMatchObject({ success: true });
  });

  it('uses exact UTF-8 bytes and active path counts, replacing a publication without counting it twice', async () => {
    const { live } = await createAuthoringFixture({ workflow });
    const first = '📘', replacement = 'Seed', other = 'x';
    const service = createLumenFixture({}, { corpusLimits: { maxBytes: 4, maxEntries: 2 } }, live);
    const publisher = await asUser(service, 'admin');
    expect(await publisher.writeLiveWorkflow(await approve(live, 'first.md', first))).toMatchObject({ success: true });
    const second = await approve(live, 'second.md', other);
    expect(await publisher.writeLiveWorkflow(second)).toEqual(conflict);
    expect(await live.applyEdit({ docId: 'first.md', mode: 'replace', baseRevision: 0, baseHash: hash(first), patch: replacement }, editor))
      .toMatchObject({ success: true });
    expect(await publisher.writeLiveWorkflow(await approve(live, 'first.md', replacement, 3, 1))).toMatchObject({ success: true });
    const limited = await asUser(createLumenFixture({}, { corpusLimits: { maxEntries: 1 } }, live), 'admin');
    expect(await limited.writeLiveWorkflow(second)).toEqual(conflict);
    expect(await service.search('Seed')).toMatchObject([{ path: 'first.md' }]);
    expect(await live.readCorpus({ maxEntries: 1, maxBytes: 4 })).toMatchObject([{ docId: 'first.md', content: replacement }]);
  });

  it('indexes real environments across SQL batches and ignores proof anchors and examples inside code', async () => {
    const { live } = await createAuthoringFixture({ workflow });
    const many = Array.from({ length: 265 }, (_, i) => theorem('m-' + i)).join('\n\n');
    expect(await live.writeLiveWorkflow(await approve(live, 'many.md', many), admin)).toMatchObject({ success: true });
    const code = '```md\n' + theorem('m-264') + '\n```\n\n:::proof{id="m-264" of="m-1"}\nDone.\n:::';
    expect(await live.writeLiveWorkflow(await approve(live, 'code.md', code), admin)).toMatchObject({ success: true });
    const duplicate = await approve(live, 'duplicate.md', theorem('m-264'));
    expect(await live.writeLiveWorkflow(duplicate, admin)).toEqual(conflict);
    const repeated = await approve(live, 'local.md', [theorem('unique'), theorem('unique')].join('\n\n'));
    expect(await live.writeLiveWorkflow(repeated, admin)).toEqual(conflict);
    expect((await createLumenFixture({}, {}, live).getTheoremGraph()).nodes).toHaveLength(265);
  });
});

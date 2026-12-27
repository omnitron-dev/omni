import { expect, it, vi } from 'vitest';
import { asUser, createLumenFixture } from './netron-fixture.js';
import {
  ResearchCollaboration,
  type ResearchEditTransport,
  type ResearchCommit,
} from '../../prism/src/components/research-editor/collaboration.js';
import { admin, hash, createAuthoringFixture } from './authoring-fixture.js';

const docId = 'research.md';

async function room(content: string) {
  const { live, options } = await createAuthoringFixture();
  await live.applyEdit({ docId, baseRevision: 0, baseHash: hash(''), patch: content }, admin);
  const service = createLumenFixture({}, { liveEdit: options }, live);
  const transport = (rpc: ResearchEditTransport): ResearchEditTransport => ({
    getEditableDocument: path => rpc.getEditableDocument(path),
    readLiveEdits: cursor => rpc.readLiveEdits({ ...cursor, limit: 1 }),
    saveLiveEdit: request => rpc.saveLiveEdit(request),
  });
  const edits: ResearchCommit[] = [];
  const first = transport(await asUser(service, 'admin')), second = transport(await asUser(service, 'editor'));
  const a = new ResearchCollaboration({ docId, transport: first });
  const b = new ResearchCollaboration({ docId, transport: second, onCommit: edit => edits.push(edit) });
  await Promise.all([a.synchronize(), b.synchronize()]);
  expect(a.getSnapshot().status).toBe('ready');
  expect(b.getSnapshot().source).toBe(content);
  return { a, b, first, second, live, edits, service };
}

it('drops the pending draft on a real Netron denial and never issues the write', async () => {
  const { b, second, service, live } = await room('restricted');
  b.edit({ from: 0, to: 0, patch: 'local ' }, 'restricted');
  const reader = await asUser(service, 'reader');
  second.readLiveEdits = cursor => reader.readLiveEdits(cursor);
  second.saveLiveEdit = vi.fn(second.saveLiveEdit);
  await b.synchronize();
  expect(b.getSnapshot()).toMatchObject({ status: 'denied', pending: 0, source: undefined, remote: undefined });
  expect(second.saveLiveEdit).not.toHaveBeenCalled();
  expect((await live.getDocument(docId))?.revision).toBe(1);
});

it('replays a lost acknowledgement and a second writer through the original cursor exactly once', async () => {
  const source = 'same same\r\n';
  const { a, b, second, live, edits } = await room(source);
  const initialRevision = b.getSnapshot().revisionId!;
  const save = second.saveLiveEdit;
  second.saveLiveEdit = vi.fn(async request => {
    await save(request);
    throw Error('Lost response after commit');
  });
  b.edit({ from: 0, to: 0, patch: '🦊 ' }, source);
  await b.synchronize();
  expect(b.getSnapshot()).toMatchObject({ status: 'offline', revision: 1, pending: 1 });
  a.edit({ from: 5, to: 9, patch: 'next' }, source);
  await a.synchronize();
  await b.synchronize();
  expect(b.getSnapshot()).toMatchObject({ status: 'ready', source: '🦊 same next\r\n', pending: 0, revision: 3 });
  expect(second.saveLiveEdit).toHaveBeenCalledTimes(1);
  expect((await live.getHistory(docId, admin)).map(item => item.revision)).toEqual([3, 2, 1, 0]);
  expect(edits).toHaveLength(2);
  const moved = edits[0]!.mapQuote!({ revision: initialRevision, from: 5, to: 9 })!;
  expect(moved).toEqual({ revision: edits[1]!.before, from: 8, to: 12 });
  expect(edits[1]!.after).toBe(b.getSnapshot().revisionId);
  expect(edits[1]!.mapQuote!(moved)).toBeUndefined();
});

it('handles a CAS race with multiple unsaved ranges on either side of a concurrent change', async () => {
  const source = 'Alpha middle Beta';
  const { a, b, first, live } = await room(source);
  a.edit({ from: 0, to: 5, patch: 'A' }, source);
  a.edit({ from: 9, to: 13, patch: 'B' }, 'A middle Beta');
  b.edit({ from: 6, to: 12, patch: 'centered' }, source);
  const submit = first.saveLiveEdit;
  first.saveLiveEdit = vi.fn(async request => {
    first.saveLiveEdit = submit;
    await b.synchronize();
    return submit(request);
  });
  await a.synchronize();
  await b.synchronize();
  for (const editor of [a, b]) {
    expect(editor.getSnapshot()).toMatchObject({ revision: 4, pending: 0, source: 'A centered B', status: 'ready' });
  }
  expect((await live.getDocument(docId))?.content).toBe('A centered B');
});

it('edits opposite ends of a million-character disk article without submitting the article as a patch', async () => {
  const source = '# Bounds\r\n\r\n' + ('Theorem. ' + 'bounded '.repeat(124) + '\r\n\r\n').repeat(1000) + '## Gaps\r\n\r\n$π$';
  expect(source.length).toBeGreaterThan(1_000_000);
  const { live, options } = await createAuthoringFixture({ maxPatchBytes: 32 });
  const service = createLumenFixture({ [docId]: source }, { liveEdit: options }, live);
  const a = new ResearchCollaboration({ docId, transport: await asUser(service, 'admin') });
  const b = new ResearchCollaboration({ docId, transport: await asUser(service, 'editor') });
  await a.synchronize();
  await b.synchronize();
  expect(a.getSnapshot().limits?.maxPatchBytes).toBe(32);
  expect(a.edit({ from: 2, to: 8, patch: 'Sharp bounds' }, source)).toBe(true);
  expect(b.edit({ from: source.length - 2, to: source.length - 1, patch: '2π' }, source)).toBe(true);
  await a.synchronize();
  await b.synchronize();
  await a.synchronize();
  const result = await live.getDocument(docId);
  expect(result?.revision).toBe(2);
  expect(result?.hash).toBe(hash(source.replace('Bounds', 'Sharp bounds').replace('π', '2π')));
  for (const session of [a, b]) {
    expect(session.getSnapshot().revision).toBe(2);
    expect(session.getSnapshot().pending).toBe(0);
    expect(session.getSnapshot().source === result?.content).toBe(true);
  }
}, 15_000);

it('orders concurrent same-position insertions by commit and preserves UTF-16 quote offsets', async () => {
  const source = 'x\r\nπ';
  const {a, b, live, edits} = await room(source);
  expect(a.edit({from: 3, to: 3, patch: '🧮'}, source)).toBe(true);
  expect(b.edit({from: 3, to: 3, patch: '∑'}, source)).toBe(true);
  const revision = b.getSnapshot().revisionId!;
  await a.synchronize();
  await b.synchronize();
  await a.synchronize();
  for (const editor of [a, b]) {
    expect(editor.getSnapshot()).toMatchObject({status: 'ready', revision: 3, pending: 0, source: 'x\r\n🧮∑π'});
  }
  const quote = edits[0]!.mapQuote!({revision, from: 3, to: 4});
  expect(edits[1]!.mapQuote!(quote!)).toEqual({ revision: a.getSnapshot().revisionId, from: 6, to: 7 });
  expect((await live.getHistory(docId, admin)).map(item => item.revision)).toEqual([3, 2, 1, 0]);
});

it('requires a human decision on overlapping operations and rejects a decision on a stale comparison', async () => {
  const { a, b, live } = await room('draft');
  a.edit({ from: 0, to: 5, patch: 'left' }, 'draft');
  b.edit({ from: 0, to: 5, patch: 'right' }, 'draft');
  await a.synchronize();
  await b.synchronize();
  const reviewed = b.getSnapshot();
  expect(reviewed).toMatchObject({ status: 'conflict', source: 'right', remote: 'left' });
  a.edit({ from: 4, to: 4, patch: '!' }, 'left');
  await a.synchronize();
  await b.synchronize();
  expect(b.resolve(reviewed, 'outdated')).toBe(false);
  expect((await live.getDocument(docId))?.content).toBe('left!');
  expect(b.resolve(b.getSnapshot(), 'left! and right')).toBe(true);
  await b.synchronize();
  await a.synchronize();
  expect(a.getSnapshot()).toMatchObject({ revision: 4, source: 'left! and right' });
});

it('never treats an older non-range edit as a precise text operation', async () => {
  const { b, live, edits } = await room('old');
  b.edit({ from: 3, to: 3, patch: ' local' }, 'old');
  await live.applyEdit({ docId, baseRevision: 1, baseHash: hash('old'), patch: 'new', mode: 'replace' }, admin);
  await b.synchronize();
  expect(b.getSnapshot()).toMatchObject({ status: 'conflict', source: 'old local', remote: 'new' });
  expect(edits).toHaveLength(0);
  expect(b.resolve(b.getSnapshot(), 'new')).toBe(true);
  await b.synchronize();
  expect(b.getSnapshot()).toMatchObject({ pending: 0, revision: 2, source: 'new' });
});

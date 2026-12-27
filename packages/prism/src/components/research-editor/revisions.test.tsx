import { createHash } from 'node:crypto';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TestWrapper } from '../../../tests/fixtures/test-utils.js';
import { matches } from '../research/changes.js';
import { CollaborativeResearchEditor } from './collaborative-editor.js';
import { ResearchCollaboration, type ResearchCommit, type ResearchEditTransport } from './collaboration.js';
import type { ResearchHistoricalRevision, ResearchHistoryTransport } from './revisions.js';
import { comparisonRanges } from './source-input.js';

const docId = 'paper.md';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const version = (revision: number, content = 'Text ' + revision): ResearchHistoricalRevision => ({
  revision,
  content,
  docId,
  hash: hash(content),
  byteLength: Buffer.byteLength(content),
  updatedAt: revision * 1000,
  author: revision ? 'Author ' + revision : null,
  restoredFrom: null,
});
const button = (name: string) => screen.getByRole('button', { name });
const choose = async (name: string) => {
  await waitFor(() => expect(button(name)).toBeEnabled());
  fireEvent.click(button(name));
};
afterEach(cleanup);

function fixture() {
  const versions = Array.from({ length: 14 }, (_, i) => version(i));
  const head = () => versions.at(-1)!;
  const operations: string[] = [];
  const transport: ResearchEditTransport & ResearchHistoryTransport = {
    getEditableDocument: async () => head(),
    readLiveEdits: vi.fn(async ({ afterRevision }) => ({
      docId,
      more: false,
      changes: versions.slice(afterRevision + 1).map(({ revision, hash, content }) => ({
        revision,
        hash,
        from: 0,
        to: versions[revision - 1]!.content.length,
        patch: content,
        operationId: operations[revision] ?? null,
      })),
    })),
    saveLiveEdit: vi.fn(async () => ({ success: false, revision: head().revision })),
    listLiveRevisions: vi.fn(async ({ beforeRevision = versions.length, limit = 12 }) => ({
      docId,
      headRevision: head().revision,
      headHash: head().hash,
      revisions: versions.slice(Math.max(0, beforeRevision - limit), beforeRevision).reverse(),
      more: beforeRevision > limit,
    })),
    getLiveRevision: vi.fn(async ({ revision }) => versions[revision] ?? null),
    restoreLiveRevision: vi.fn(async ({ operationId, revision }) => {
      operations[versions.length] = operationId;
      versions.push(version(versions.length, versions[revision]!.content));
      return { success: true, ...head() };
    }),
  };
  const onCommit = vi.fn<(commit: ResearchCommit) => void>();
  const session = new ResearchCollaboration({ docId, transport, onCommit });
  async function open() {
    render(
      <TestWrapper>
        <CollaborativeResearchEditor session={session} initialMode="source" autoSave={false} />
      </TestWrapper>
    );
    await screen.findByRole('button', { name: 'History' });
    expect(transport.listLiveRevisions).not.toHaveBeenCalled();
    await choose('History');
    await screen.findByRole('button', { name: 'Restore this revision' });
  }
  return { session, transport, versions, onCommit, open };
}

describe('revision review', () => {
  it('fetches bodies on demand, navigates by keyboard across pages, compares two revisions and restores one', async () => {
    const { open, transport, session, versions, onCommit } = fixture();
    await open();
    expect(transport.getLiveRevision).toHaveBeenCalledTimes(1);
    await choose('Compare other revisions with this one');
    await choose('Older revisions');
    await waitFor(() => expect(button('Revision 1')).toHaveFocus());
    expect(button('Revision 1')).toHaveAccessibleDescription(/Author 1/);
    await choose('Revision 1');
    await waitFor(() => expect(button('Restore this revision')).toBeEnabled());
    await choose('Preview');
    expect(await screen.findByText('Text 1', { exact: true })).toBeVisible();
    await choose('Restore this revision');
    expect(transport.restoreLiveRevision).not.toHaveBeenCalled();
    await choose('Confirm restore');
    await waitFor(() => expect(session.getSnapshot().revision).toBe(14));
    expect(versions[14]!.content).toBe('Text 1');
    expect(versions[13]!.content).toBe('Text 13');
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(transport.restoreLiveRevision).toHaveBeenCalledWith({
      docId,
      revision: 1,
      hash: hash('Text 1'),
      baseRevision: 13,
      baseHash: hash('Text 13'),
      operationId: expect.any(String),
    });
    expect(transport.saveLiveEdit).not.toHaveBeenCalled();
  });

  it('reads the live cursor on explicit refresh, including a host without push', async () => {
    const { open, transport, session, versions } = fixture();
    await open();
    await choose('Restore this revision');
    versions.push(version(14));
    await act(() => session.synchronize(false));
    expect(screen.queryByRole('button', { name: 'Confirm restore' })).toBeNull();
    versions.push(version(15));
    await choose('Reload latest revisions');
    await screen.findByRole('button', { name: 'Revision 15' });
    await waitFor(() => expect(button('Restore this revision')).toBeEnabled());
    expect(session.getSnapshot().revision).toBe(15);
    expect(transport.restoreLiveRevision).not.toHaveBeenCalled();
  });

  it('does not repeat an unacknowledged restore and refuses overlapping local input', async () => {
    const { session, transport, versions, onCommit } = fixture();
    await session.synchronize();
    const prior = session.getSnapshot();
    const send = transport.restoreLiveRevision;
    transport.restoreLiveRevision = vi.fn(async (request) => {
      await send(request);
      throw Error('reply lost');
    });
    const restoring = session.restoreRevision(versions[2]!, prior);
    expect(session.edit({ from: 0, to: 0, patch: 'local' }, prior.source!)).toBe(false);
    expect(await session.restoreRevision(versions[1]!, prior)).toBe('blocked');
    expect(await restoring).toBe('restored');
    expect(session.getSnapshot()).toMatchObject({ source: 'Text 2', pending: 0, revision: 14 });
    expect(await session.restoreRevision(versions[1]!, prior)).toBe('stale');
    expect(transport.restoreLiveRevision).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledTimes(1);
  });

  it('blocks another write until an unknown outcome is explicitly reconciled', async () => {
    const { open, transport } = fixture();
    transport.restoreLiveRevision = vi.fn(async () => {
      throw Error('lost');
    });
    await open();
    await choose('Restore this revision');
    await choose('Confirm restore');
    await screen.findByText(/did not confirm/);
    expect(button('Restore this revision')).toBeDisabled();
    await choose('Revision 10');
    await waitFor(() => expect(button('Restore this revision')).toBeDisabled());
    await choose('Reload latest revisions');
    await waitFor(() => expect(button('Restore this revision')).toBeEnabled());
    expect(transport.restoreLiveRevision).toHaveBeenCalledTimes(1);
  });

  it('refuses to overwrite an unsent draft', async () => {
    const { session, transport, versions } = fixture();
    await session.synchronize();
    const before = session.getSnapshot();
    session.edit({ from: 0, to: 0, patch: 'Pending ' }, before.source!);
    expect(await session.restoreRevision(versions[0]!, before)).toBe('blocked');
    expect(transport.restoreLiveRevision).not.toHaveBeenCalled();
    expect(session.getSnapshot().source).toBe('Pending Text 13');
  });

  it('drops late bodies after revocation and closes the active session on a denied read', async () => {
    const { session, transport, versions } = fixture();
    await session.synchronize();
    let reply!: (item: ResearchHistoricalRevision) => void;
    transport.getLiveRevision = () =>
      new Promise((resolve) => {
        reply = resolve;
      });
    const late = session.getRevision(1);
    transport.listLiveRevisions = async () => {
      throw Object.assign(Error('Denied'), { status: 403 });
    };
    await expect(session.listRevisions()).rejects.toThrow();
    reply(versions[1]!);
    await expect(late).rejects.toThrow();
    expect(session.getSnapshot()).toMatchObject({ status: 'denied', source: undefined });
  });

  it('rejects corrupt bodies, other documents and gaps in metadata', async () => {
    const { session, transport, versions } = fixture();
    await session.synchronize();
    transport.getLiveRevision = async () => ({ ...versions[1]!, content: 'changed' });
    await expect(session.getRevision(1)).rejects.toThrow();
    transport.getLiveRevision = async () => ({ ...versions[1]!, docId: 'unrelated' });
    await expect(session.getRevision(1)).rejects.toThrow();
    const page = await session.listRevisions();
    transport.listLiveRevisions = async () => ({ ...page, revisions: page.revisions.slice(1) });
    await expect(session.listRevisions()).rejects.toThrow();
    expect(transport.restoreLiveRevision).not.toHaveBeenCalled();
  });

  it('separates changes in distant chapters while preserving UTF-16 and line breaks', () => {
    const a = '∆ 😀\r\nunchanged\r\nlast section\r\n';
    const b = '∆ 😁\r\nunchanged\r\nlast section!\r\n';
    const changes = comparisonRanges(a, b);
    expect(matches(a, b, changes)).toBe(true);
    expect(changes).toHaveLength(2);
    const repeated = 'x'.repeat(1_000_000);
    expect(comparisonRanges(repeated, 'a' + repeated + 'b')).toHaveLength(1);
  });
});

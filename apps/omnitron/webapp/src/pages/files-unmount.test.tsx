// @vitest-environment happy-dom

import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import FilesPage from './files';

const rpc = vi.hoisted(() => ({
  trash: vi.fn(),
  beginUpload: vi.fn(async () => ({ id: 'upload' })),
  uploadChunk: vi.fn(async () => ({ offset: 1 })),
  finishUpload: vi.fn(),
  abortUpload: vi.fn(),
  acknowledgeUpload: vi.fn(async () => undefined),
  readChunk: vi.fn(async () => ({ offset: 0, data: 'YQ==', sha256: 'digest', eof: true })),
}));
const encode = vi.hoisted(() => vi.fn());
vi.mock('src/components/files/model', async importOriginal => ({
  ...await importOriginal<typeof import('src/components/files/model')>(),
  encodeChunk: encode,
}));
vi.mock('src/netron/client', () => ({
  nodes: { listNodes: async () => [] },
  files: {
    ...rpc,
    transfers: async () => [],
    roots: async () => ({ protocol: 1, roots: [{ id: 'work', label: 'Work', readOnly: false }] }),
    list: async () => ({
      entries: ['a.txt', 'b.txt'].map(name => ({
        name, path: name, kind: 'file', version: 'original', size: 1, modifiedAt: '2026-11-02',
      })),
      next: null, revision: 'one',
    }),
  },
}));

beforeAll(() => { Element.prototype.scrollIntoView = vi.fn(); });
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(accept => { resolve = accept; });
  return { promise, resolve };
}

async function openFiles() {
  const view = render(<MemoryRouter><FilesPage /></MemoryRouter>);
  const left = await screen.findByRole('table', { name: 'left files' });
  await within(left).findByRole('row', { name: 'file b.txt' });
  return {
    unmount: view.unmount,
    async choose(name: RegExp) {
      fireEvent.click(screen.getByRole('button', { name: 'left panel actions' }));
      fireEvent.click(await screen.findByRole('menuitem', { name }));
    },
    upload(content: string) {
      fireEvent.click(screen.getByRole('button', { name: 'Upload from this computer' }));
      const input = view.container.querySelector<HTMLInputElement>('input[type=file]')!;
      fireEvent.change(input, { target: { files: [new File([content], 'new.txt')] } });
    },
  };
}

it('does not move a second item after access is lost during the first move', async () => {
  const move = deferred<void>();
  rpc.trash.mockReturnValueOnce(move.promise);
  const page = await openFiles();
  fireEvent.click(screen.getByRole('checkbox', { name: 'Select loaded left entries' }));
  await page.choose(/^Move to trash/);
  const dialog = within(await screen.findByRole('dialog', { name: 'Move to trash' }));
  expect(dialog.getByText('a.txt')).toBeTruthy();
  expect(dialog.getByText('b.txt')).toBeTruthy();
  fireEvent.click(dialog.getByRole('button', { name: 'Move to trash' }));
  expect(rpc.trash).toHaveBeenCalledTimes(1);
  page.unmount();
  await act(async () => { move.resolve(); });
  expect(rpc.trash).toHaveBeenCalledExactlyOnceWith({
    nodeId: 'local', rootId: 'work', path: 'a.txt', version: 'original',
  });
});

it('releases only staging if unmounted while encoding an upload chunk', async () => {
  const chunk = deferred<{ data: string; sha256: string }>();
  encode.mockReturnValueOnce(chunk.promise);
  const page = await openFiles();
  page.upload('a');
  await waitFor(() => expect(encode).toHaveBeenCalledTimes(1));
  page.unmount();
  await act(async () => { chunk.resolve({ data: 'YQ==', sha256: 'digest' }); });
  expect(rpc.uploadChunk).not.toHaveBeenCalled();
  expect(rpc.finishUpload).not.toHaveBeenCalled();
  expect(rpc.abortUpload).toHaveBeenCalledExactlyOnceWith({ nodeId: 'local', id: 'upload' });
});

it('leaves a publication receipt intact if confirmation arrives after unmount', async () => {
  const commit = deferred<void>();
  rpc.finishUpload.mockReturnValueOnce(commit.promise);
  const page = await openFiles();
  page.upload('');
  await waitFor(() => expect(rpc.finishUpload).toHaveBeenCalledTimes(1));
  page.unmount();
  await act(async () => { commit.resolve(); });
  expect(rpc.abortUpload).not.toHaveBeenCalled();
  expect(rpc.acknowledgeUpload).not.toHaveBeenCalled();
});

it('never saves a browser download if its final verification completes after unmount', async () => {
  const checksum = deferred<{ sha256: string }>();
  encode.mockReturnValueOnce(checksum.promise);
  const page = await openFiles();
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  await page.choose(/^Download to this computer/);
  await waitFor(() => expect(encode).toHaveBeenCalledTimes(1));
  page.unmount();
  await act(async () => { checksum.resolve({ sha256: 'digest' }); });
  expect(rpc.readChunk).toHaveBeenCalledTimes(1);
  expect(click).not.toHaveBeenCalled();
});

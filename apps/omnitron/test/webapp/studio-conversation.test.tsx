// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import '@testing-library/jest-dom/vitest';
import StudioPage from '../../webapp/src/pages/studio.js';

const studio = vi.hoisted(() => ({ workspace: vi.fn(), thread: vi.fn(), send: vi.fn(), cancel: vi.fn() }));
vi.mock('src/netron/client', () => ({ studio }));
vi.mock('src/auth/access', () => ({
  useAccess: () => ({ snapshot: { userId: 'reader' }, can: (p: string) => ['OmnitronStudio.send', 'OmnitronStudio.thread', 'OmnitronStudio.cancel'].includes(p) }),
}));
vi.mock('@omnitron-dev/prism/components/snackbar', () => ({ useSnackbar: () => ({ info: vi.fn() }) }));

const model = { id: 'small', label: 'Small', classes: ['general'], qualityTier: 'standard', costTier: 'economy', price: null, capabilities: [] };
const catalog = { provider: 'codex', connector: 'test', revision: 'r1', models: [model] };
const threads = ['one', 'two'].map(id => ({
  id, title: 'Conversation ' + id, stack: 'dev', updatedAt: 1, provider: 'codex',
  assignment: {
    preferences: { requirements: {}, role: 'analyst' },
    selection: { provider: 'codex', connector: 'test', catalogRevision: 'r1', model: model.id, mode: 'automatic',
      basis: 'declared-tier', qualityTier: model.qualityTier, costTier: model.costTier, price: null },
  },
}));

beforeEach(() => {
  studio.workspace.mockResolvedValue({ account: 'reader', catalogs: [catalog], threads, older: null });
  studio.thread.mockImplementation(({ threadId }) => ({
    thread: threads.find(t => t.id === threadId), beforeTurn: null,
    turns: [{ id: 'last-' + threadId, prompt: 'Earlier in ' + threadId, status: 'completed', answer: '' }],
  }));
  studio.send.mockImplementation(({ threadId, turnId }) => ({ threadId, turnId }));
  studio.cancel.mockResolvedValue({ status: 'withdrawn' });
});
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const path = '/projects/sample/studio?stack=dev';
const message = () => screen.getByRole('textbox', { name: 'Message' });
const enter = (value: string) => fireEvent.change(message(), { target: { value } });
const button = (name: string) => screen.getByRole('button', { name });
const send = () => fireEvent.click(button('Send message'));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

async function open(last = '&team=two') {
  const router = createMemoryRouter([{ path: '*', element: <StudioPage /> }], {
    initialEntries: [path + '&team=one', path + last],
  });
  const view = render(<RouterProvider router={router} />);
  await screen.findByRole('textbox', { name: 'Message' });
  return {
    go: async (step: number) => {
      await act(async () => { await router.navigate(step); });
      await screen.findByRole('textbox', { name: 'Message' });
    },
    attach: (result: Promise<ArrayBuffer>) => {
      const file = { size: 4, arrayBuffer: () => result };
      fireEvent.change(view.container.querySelector('input[type="file"]')!, { target: { files: [file] } });
    },
  };
}

it('restores only the matching draft when moving through browser history', async () => {
  const { go } = await open();
  enter('two only');
  await go(-1);
  expect(message()).toHaveValue('');
  enter('one only');
  await go(1);
  expect(message()).toHaveValue('two only');
  send();
  await waitFor(() => expect(message()).toHaveValue(''));
  expect(studio.send).toHaveBeenCalledWith(expect.objectContaining({ threadId: 'two', prompt: 'two only', after: 'last-two' }));
  await go(-1);
  expect(message()).toHaveValue('one only');
});

it('keeps an unconfirmed request with its recipient through Back, Forward, retry and withdrawal', async () => {
  const { go } = await open();
  const reply = deferred<never>();
  studio.send.mockReturnValueOnce(reply.promise).mockRejectedValueOnce(Error('Still waiting'));
  enter('two only');
  send();
  await go(-1);
  enter('one only');
  await act(async () => { reply.reject(Error('Missing reply')); });
  expect(screen.queryByText(/Missing reply|Retry same request|Withdraw request/)).toBeNull();
  expect(message()).toHaveValue('one only');
  await go(1);
  expect(screen.getByText('Missing reply')).toBeVisible();
  expect(message()).toBeDisabled();
  fireEvent.click(button('Retry same request'));
  await screen.findByText('Still waiting');
  expect(studio.send).toHaveBeenCalledTimes(2);
  const original = studio.send.mock.calls[0]![0];
  expect(studio.send.mock.calls[1]![0]).toEqual(original);
  fireEvent.click(button('Withdraw request'));
  await waitFor(() => expect(message()).toBeEnabled());
  expect(studio.cancel).toHaveBeenCalledWith({ project: 'sample', threadId: 'two', turnId: original.turnId });
  expect(message()).toHaveValue('two only');
  await go(-1);
  expect(message()).toHaveValue('one only');
});

it('does not redirect or erase another conversation on a late first send', async () => {
  const { go } = await open('');
  const reply = deferred<void>();
  studio.send.mockImplementationOnce(async ({ threadId, turnId }) => {
    await reply.promise;
    return { threadId, turnId };
  });
  enter('new conversation');
  send();
  expect(studio.send).toHaveBeenCalledTimes(1);
  await go(-1);
  enter('one only');
  await act(async () => { reply.resolve(); });
  expect(screen.getByText('Earlier in one')).toBeVisible();
  expect(message()).toHaveValue('one only');
  await go(1);
  expect(message()).toHaveValue('');
});

it('does not accept a receipt for another conversation', async () => {
  await open();
  studio.send.mockImplementationOnce(({ turnId }) => ({ threadId: 'one', turnId }));
  enter('two only');
  send();
  await screen.findByText('The controller did not confirm this message.');
  expect(screen.getByText('Earlier in two')).toBeVisible();
  expect(message()).toHaveValue('two only');
  expect(button('Retry same request')).toBeEnabled();
  expect(studio.send).toHaveBeenCalledTimes(1);
});

it('attaches delayed text only to the original draft and never overwrites a subsequent edit', async () => {
  const { go, attach } = await open();
  const first = deferred<ArrayBuffer>();
  enter('two');
  attach(first.promise);
  await go(-1);
  enter('one');
  await act(async () => { first.resolve(new TextEncoder().encode('file').buffer); });
  expect(message()).toHaveValue('one');
  await go(1);
  expect(message()).toHaveValue('two\n\nfile');
  const late = deferred<ArrayBuffer>();
  attach(late.promise);
  enter('edited');
  await act(async () => { late.resolve(new TextEncoder().encode('file').buffer); });
  expect(message()).toHaveValue('edited');
});

// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Link, MemoryRouter } from 'react-router-dom';
import * as ownership from '../../webapp/src/auth/owner-approval.js';
import OwnerRecoveryPage from '../../webapp/src/pages/auth/owner-recovery.js';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('src/netron/client', () => ({ daemonClient: { invoke } }));
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); invoke.mockReset(); });

const operation = '92f8ed8b-559a-4c15-a69a-3f5d503e190e';
const origin = 'https://application.example';
const protocol = 'omnitron.owner-recovery.v1';

function popup() {
  vi.stubGlobal('PublicKeyCredential', class {});
  vi.stubGlobal('isSecureContext', true);
  const opener = { postMessage: vi.fn() };
  vi.stubGlobal('opener', opener);
  return opener;
}

function openReview() {
  const opener = popup();
  render(<MemoryRouter initialEntries={['/auth/owner-recovery?operation=' + operation]}><OwnerRecoveryPage /></MemoryRouter>);
  expect(opener.postMessage).toHaveBeenCalledWith({ protocol, type: 'ready', operationId: operation }, '*');
  return opener;
}

async function receive(source: object, origin: string, operationId = operation) {
  const event = new MessageEvent('message', {
    source: source as Window, origin,
    data: { protocol, type: 'review', operationId, reviewToken: 'test-review' },
  });
  await act(async () => { window.dispatchEvent(event); });
}

it.each([operation, '', '12c48135-e679-4771-9390-cecb3a68a303'])(
  'rejects a second operation before notifying the opener or requesting a challenge (%s)',
  async second => {
    const opener = popup();
    render(<MemoryRouter initialEntries={['/auth/owner-recovery?operation=' + operation + '&operation=' + second]}>
      <OwnerRecoveryPage />
    </MemoryRouter>);
    expect(screen.getByRole('alert').textContent).toMatch(/single recovery request/);
    expect(opener.postMessage).not.toHaveBeenCalled();
    await receive(opener, origin);
    expect(invoke).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Confirm with passkey' })).toBeNull();
  }
);

it('cancels an open review when a second operation is added during confirmation', async () => {
  const opener = popup();
  const url = '/auth/owner-recovery?operation=' + operation;
  let complete!: (value: Awaited<ReturnType<typeof ownership.verifyOwner>>) => void;
  const verify = vi.spyOn(ownership, 'verifyOwner').mockImplementation(() => new Promise(resolve => { complete = resolve; }));
  render(<MemoryRouter initialEntries={[url]}>
    <Link to={url + '&%6fperation=' + operation}>Change address</Link>
    <OwnerRecoveryPage />
  </MemoryRouter>);
  invoke.mockResolvedValue({ applicationOrigin: origin, accountLabel: 'Example account' });
  await receive(opener, origin);
  fireEvent.change(screen.getByLabelText(/One-time offline code/), { target: { value: 'sample' } });
  fireEvent.click(screen.getByRole('button', { name: 'Confirm with passkey' }));
  expect(verify).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('link', { name: 'Change address' }));
  await screen.findByRole('alert');
  expect(screen.queryByText('Example account')).toBeNull();
  expect(verify.mock.calls[0]![1].aborted).toBe(true);
  await act(async () => complete({ id: '', rawId: '', type: 'public-key',
    response: { clientDataJSON: '', authenticatorData: '', signature: '' } }));
  await receive(opener, origin);
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(opener.postMessage).toHaveBeenCalledTimes(1);
});

it('only loads a review supplied by the opener for the current operation', async () => {
  const opener = openReview();
  await receive({}, origin);
  await receive(opener, origin, crypto.randomUUID());
  await receive(opener, 'null');
  expect(invoke).not.toHaveBeenCalled();
  invoke.mockResolvedValue({ applicationOrigin: origin, applicationLabel: 'Paired catalog', accountLabel: 'Owner', installationLabel: 'Primary' });
  await receive(opener, origin);
  expect(await screen.findByText('Paired catalog')).toBeTruthy();
  expect(invoke).toHaveBeenCalledWith('daemon', 'OmnitronOwnerRecovery@1.0.0', 'getChallenge',
    [{ operationId: operation, reviewToken: 'test-review' }], { skipAuth: true });
});

it('withholds the approval form when the challenge belongs to another application origin', async () => {
  const opener = openReview();
  invoke.mockResolvedValue({ applicationOrigin: origin, accountLabel: 'Private subject label' });
  await receive(opener, 'https://another.example');
  await waitFor(() => expect(screen.queryByText(/request is unavailable/)).toBeTruthy());
  expect(screen.queryByText('Private subject label')).toBeNull();
  expect(screen.queryByLabelText('One-time offline code')).toBeNull();
});

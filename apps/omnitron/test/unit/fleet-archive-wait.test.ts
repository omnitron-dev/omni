import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { fleetDelivery } from '../../src/commands/fleet-delivery.js';
import { fleetUserOperator } from '../../src/commands/fleet-user-pair.js';

const client = vi.hoisted(() => ({
  service: vi.fn(), disconnect: vi.fn(), deliverSystemInputs: vi.fn(), placeUserOperator: vi.fn(),
}));
const connect = vi.hoisted(() => vi.fn(() => client));
const metadata = vi.hoisted(() => vi.fn());
vi.mock('../../src/daemon/daemon-client.js', () => ({ createDaemonClient: connect }));
vi.mock('../../src/commands/daemon-required.js', () => ({ requireDaemon: async () => true }));
vi.mock('../../src/commands/output.js', () => ({ emitJson: () => true, emitError: vi.fn() }));
vi.mock('../../src/services/fleet-delivery-inputs.js', async original => ({
  ...await original<typeof import('../../src/services/fleet-delivery-inputs.js')>(),
  loadDelivery: async () => ({ operator: { bytes: 124_595_154 } }),
}));
vi.mock('../../src/services/fleet-delivery.js', () => ({ checkDeliveryReply: vi.fn() }));
vi.mock('../../src/services/fleet-user-operator.js', () => ({
  stagePlacement: (_file: string, commandId: string, inspect: boolean) =>
    ({ commandId, operation: inspect ? 'inspect-placement' : 'place' }),
}));
vi.mock('../../src/services/user-operator-placement.js', async original => ({
  ...await original<typeof import('../../src/services/user-operator-placement.js')>(),
  readPlacement: () => ({ qualification: 'a'.repeat(64) }), operatorMetadata: metadata,
}));

const previous = process.exitCode;
const pins = { manifest: 'b'.repeat(64), review: 'c'.repeat(64) };
afterEach(() => { process.exitCode = previous; vi.resetAllMocks(); });

it.each(['operator', 'plan', 'inspect'])('budgets the archive only for an operator transfer (%s)', async op => {
  client.service.mockResolvedValue(client);
  await fleetDelivery(op, randomUUID(), pins);
  expect(connect).toHaveBeenCalledExactlyOnceWith(undefined, op === 'operator' ? 9_406_000 : 1_680_000);
  expect(client.deliverSystemInputs).toHaveBeenCalledOnce();
});

it.each([false, true])('uses the reviewed user archive size only for placement (inspect %s)', async inspect => {
  client.service.mockResolvedValue(client);
  metadata.mockReturnValue({ op: { bytes: 124_595_154 } });
  client.placeUserOperator.mockResolvedValue({ commandId: pins.review, installed: true, activationAuthorized: false });
  await fleetUserOperator('/input', { review: pins.review, inspect });
  expect(connect).toHaveBeenCalledExactlyOnceWith(undefined, inspect ? 3_060_000 : 10_786_000);
  expect(metadata).toHaveBeenCalledTimes(inspect ? 0 : 1);
  expect(client.placeUserOperator).toHaveBeenCalledExactlyOnceWith({
    commandId: pins.review, operation: inspect ? 'inspect-placement' : 'place',
  });
});

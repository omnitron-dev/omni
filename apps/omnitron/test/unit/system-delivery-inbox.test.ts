import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const guest = vi.hoisted(() => ({ base: '', unlocked: vi.fn(), review: 'a'.repeat(64) }));
vi.mock('../../src/commands/systemd-pair.js', () => ({ lockSystemPair: () => guest.unlocked }));
vi.mock('../../src/commands/system-delivery-site.js', async importOriginal => {
  const source = await importOriginal<typeof import('../../src/commands/system-delivery-site.js')>();
  return {
    ...source,
    get inboxRoot() { return path.join(guest.base, 'requests'); },
    get deliveryRoot() { return path.join(guest.base, 'installed'); },
    adminDirectory(directory: string, mode?: number) {
      expect(directory === guest.base || directory.startsWith(guest.base + path.sep)).toBe(true);
      const stat = fs.lstatSync(directory);
      if (!stat.isDirectory() || mode !== undefined && (stat.mode & 0o777) !== mode) throw Error('Unexpected inbox mode');
    },
    deliverySite: () => ({ review: guest.review, bytes: Buffer.from(guest.review), binding: { schema: 1 } }),
  };
});
vi.mock('../../src/commands/service-record.js', async importOriginal => {
  const source = await importOriginal<typeof import('../../src/commands/service-record.js')>();
  return { ...source, readOwnedServiceBytes(file: string, uid: number, size: number, privateFile: boolean) {
    expect(uid).toBe(0);
    expect(privateFile).toBe(true);
    return source.readOwnedServiceBytes(file, process.getuid!(), size, privateFile);
  } };
});
import { systemDeliveryCommand } from '../../src/commands/system-delivery.js';
import { inboxRoot } from '../../src/commands/system-delivery-site.js';

const options = () => ({ nodeId: randomUUID(), account: 'receiver', instance: '/srv/work', state: '/srv/work',
  endpoint: 'e'.repeat(64), fingerprint: 'SHA256:' + 'a'.repeat(43), operatorReview: 'c'.repeat(64),
  review: guest.review, inboxId: randomUUID() });

beforeEach(() => {
  guest.base = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-inbox-'));
  guest.unlocked.mockClear();
  guest.review = 'a'.repeat(64);
});
afterEach(() => { fs.rmSync(guest.base, { recursive: true, force: true }); });

it('persists one receiver-owned inbox outside its upload and only observes after a lost reply', async () => {
  const request = options();
  const result = await systemDeliveryCommand('inbox', request);
  expect(result).toEqual({ phase: 'inbox-ready', review: guest.review, activationAuthorized: false,
    inboxId: request.inboxId, recipient: { schema: 1 } });
  const directory = path.join(inboxRoot, request.inboxId);
  expect(fs.readdirSync(directory)).toEqual([]);
  expect(fs.statSync(directory).mode & 0o777).toBe(0o700);
  fs.writeFileSync(path.join(directory, 'operator.json'), 'partial', { mode: 0o600 });
  await expect(systemDeliveryCommand('inbox', request)).rejects.toThrow('already issued');
  expect(await systemDeliveryCommand('inbox-status', request)).toEqual(result);
  expect(fs.readFileSync(path.join(directory, 'operator.json'), 'utf8')).toBe('partial');
  await expect(systemDeliveryCommand('inbox-status', { ...request, planReview: 'f'.repeat(64) })).rejects.toThrow('binding changed');
  guest.review = 'b'.repeat(64);
  await expect(systemDeliveryCommand('inbox-status', { ...request, review: guest.review })).rejects.toThrow('binding changed');
  expect(guest.unlocked).toHaveBeenCalledTimes(5);
});

it('rejects a transplanted directory, missing receipts and changed permissions without reissuing', async () => {
  const request = options();
  await expect(systemDeliveryCommand('inbox-status', request)).rejects.toThrow();
  expect(fs.readdirSync(guest.base)).toEqual([]);
  await systemDeliveryCommand('inbox', request);
  const directory = path.join(inboxRoot, request.inboxId);
  fs.chmodSync(directory, 0o755);
  await expect(systemDeliveryCommand('inbox-status', request)).rejects.toThrow('mode');
  fs.renameSync(directory, directory + '.previous');
  fs.mkdirSync(directory, { mode: 0o700 });
  await expect(systemDeliveryCommand('inbox-status', request)).rejects.toThrow('binding changed');
  fs.unlinkSync(directory + '.json');
  await expect(systemDeliveryCommand('inbox-status', request)).rejects.toThrow();
  await expect(systemDeliveryCommand('inbox', request)).rejects.toThrow('already issued');
});

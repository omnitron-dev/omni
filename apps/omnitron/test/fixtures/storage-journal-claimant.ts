import { openStorageJournal, StorageJournalFullError } from '../../src/shared/storage-batch.js';
import { once } from 'node:events';
import { writeSync } from 'node:fs';
import { createInterface } from 'node:readline';
import type { StorageJournalOptions } from '../../src/shared/storage-batch.js';
// Only synthetic inputs travel over the test pipe. No secrets in arguments.
const lines = createInterface({ input: process.stdin });
const [message] = await once(lines, 'line');
const { file, policy, secret, id, deadline, phase, maxEntries, approval } = JSON.parse(message);
const options: StorageJournalOptions = {
  file,
  policy,
  maxEntries,
  integrityKey: Buffer.from(secret, 'hex'),
  async execute() {
    writeSync(1, 'issued\n');
    process.exit(81); // abrupt process loss before an outcome is known
  },
  async readReceipt(key) {
    return { ...key, outcome: 'committed' };
  },
};
const { journal, close, approve } = openStorageJournal(options);
writeSync(1, 'ready\n');
await once(lines, 'line');
if (phase === 'quota') {
  try {
    approve(approval);
    writeSync(1, 'approved\n');
  } catch (error) {
    if (!(error instanceof StorageJournalFullError) || error.reason !== 'limit') throw error;
    writeSync(1, 'full\n');
  }
} else if (phase === 'dispatch') {
  const { key } = (await journal.resolve(id))!;
  if (await journal.claim(key, deadline)) await journal.execute(key, deadline);
  writeSync(1, 'lost\n');
} else {
  const { key } = (await journal.resolve(id))!;
  const acquired = await journal.claimSettlement({ ...key, outcome: 'committed' });
  writeSync(1, acquired ? 'settled\n' : 'lost\n');
  if (acquired) process.exit(82);
}
close();
lines.close();
process.stdin.destroy();

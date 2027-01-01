// Supply two previously occupied slots after a run, without a timer or
// production hooks. Helpers import the unmodified worker entry point.
import fs from 'node:fs';
import path from 'node:path';
import { workerData } from 'node:worker_threads';

const { extraReaders, opened, releaseAfter } = workerData;
const open = fs.openSync;
fs.openSync = function (...args) {
  const fd = open(...args);
  if (typeof args[0] === 'string' && args[0].startsWith(workerData.file + path.sep) &&
      Atomics.add(opened, 0, 1) + 1 === releaseAfter) Atomics.add(extraReaders, 0, 2);
  return fd;
};
await import('../../apps/omnitron/bin/sdk-measure.js');

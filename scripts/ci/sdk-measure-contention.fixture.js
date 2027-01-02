// Supply two previously occupied slots after a run, without a timer or
// production hooks. Helpers import the unmodified worker entry point.
import fs from 'node:fs';
import path from 'node:path';
import { Worker, workerData } from 'node:worker_threads';

const { extraReaders, opened, releaseAfter } = workerData;
const open = fs.openSync;
fs.openSync = function (...args) {
  const fd = open(...args);
  if (typeof args[0] === 'string' && args[0].startsWith(workerData.file + path.sep) &&
      Atomics.add(opened, 0, 1) + 1 === releaseAfter) Atomics.add(extraReaders, 0, 2);
  return fd;
};
// Delay the second helper's first eight names. The first helper must get
// its next block before the delayed one finishes, not after the whole round.
if (workerData.pipeline) {
  const post = Worker.prototype.postMessage;
  let release;
  Worker.prototype.postMessage = function (value, ...rest) {
    if (value?.[0] === '024') {
      const timeout = setTimeout(() => { throw Error('An idle reader waited for its slower neighbour'); }, 5000);
      release = () => { clearTimeout(timeout); post.call(this, value, ...rest); };
      return;
    }
    const result = post.call(this, value, ...rest);
    if (value?.[0] === '040' && release) {
      Atomics.store(workerData.pipeline, 0, 1);
      if (workerData.cancel) Atomics.store(workerData.shared, 0, 1);
      release();
    }
    return result;
  };
}
await import('../../apps/omnitron/bin/sdk-measure.js');

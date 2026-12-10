import { parentPort, workerData } from 'node:worker_threads';
import { LogManager, type LogManagerConfig } from './log-manager.js';
import type { OwnerLogReply, OwnerLogRequest } from './owner-log-store.js';

const port = parentPort!;
const manager = new LogManager(workerData as LogManagerConfig);
const journal = manager.journal;
if (!journal) throw new Error('The execution owner requires a durable application log journal');
const send = (reply: OwnerLogReply) => port.postMessage(reply);
let stats = manager.journalStats()!;
const timer = setInterval(() => {
  try { stats = manager.journalStats()!; }
  catch (error) {
    // Keep accepting retries after a transient database error. Preserve the
    // last measured backlog until a subsequent sample can read it.
    stats = { ...stats, error: error instanceof Error ? error.message : String(error) };
  }
  send({ stats });
}, 1000);
timer.unref();
port.on('message', async ({ id, request }: { id: number; request: OwnerLogRequest }) => {
  try {
    switch (request.action) {
      case 'open': send({ stats }); break;
      case 'append': manager.appendToFile(request.app, request.line, request.context); break;
      case 'read': send({ id, records: journal.peek() }); return;
      case 'ack': journal.acknowledge(request.records); break;
      case 'close':
        clearInterval(timer);
        await manager.dispose();
        break;
      default: throw new Error('Unrecognized application log worker request');
    }
    send({ id });
  } catch (error) {
    send({ id, error: error instanceof Error ? error.message : String(error) });
  }
});

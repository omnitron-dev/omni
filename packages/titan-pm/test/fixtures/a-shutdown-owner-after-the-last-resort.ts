/** Other listeners can be present while a fork is still loading. */
import { installLastResortErrorHandlers } from '../../src/last-resort-handlers.js';

const mode = process.argv[2] ?? 'programming-error';
installLastResortErrorHandlers({ forceExitAfterMs: mode === 'owner-hangs' ? 300 : 1_500 });

if (mode === 'owner-hangs') {
  process.on('uncaughtException', () => {
    process.stdout.write('owner-started\n');
    setInterval(() => {}, 1_000);
  });
} else {
  process.on('uncaughtException', (err: NodeJS.ErrnoException) => {
    if (err.code !== 'ECONNREFUSED') process.stdout.write('application-shutdown\n');
  });
  process.on('uncaughtException', (err: NodeJS.ErrnoException) => {
    if (err.code === 'ECONNREFUSED') return;
    process.stdout.write('service-shutdown\n');
    setTimeout(() => process.exit(3), 50);
  });
}

if (mode === 'operational-error') {
  // What a database or network blip looks like: the clients recover, and the
  // process must keep working.
  const err: NodeJS.ErrnoException = new Error('connect ECONNREFUSED 127.0.0.1:5432');
  err.code = 'ECONNREFUSED';
  setImmediate(() => {
    throw err;
  });
  setTimeout(() => {
    process.stdout.write('still-running\n');
    process.exit(0);
  }, 300);
} else {
  setImmediate(() => {
    throw new Error('a programming error');
  });
}

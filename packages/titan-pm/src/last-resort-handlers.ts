/**
 * The fork needs error handling while the worker runtime and its dependencies
 * load. Once the runtime can dispose the service it takes over both events.
 * Before that handoff, yield to any other owner within the child's budget.
 */

import { isOperationalError } from '@omnitron-dev/titan/utils';
import { childShutdownWindowMs } from './shutdown-windows.js';

function describe(err: unknown): Record<string, unknown> {
  return err instanceof Error
    ? { message: err.message, stack: err.stack, type: err.name }
    : { message: String(err) };
}

function emit(level: number, msg: string, err: unknown): void {
  process.stderr.write(
    JSON.stringify({ level, time: new Date().toISOString(), pid: process.pid, msg, err: describe(err) }) + '\n',
  );
}

export interface LastResortOptions {
  /** Window the other listeners get before the exit is enforced. */
  forceExitAfterMs?: number;
}

export function installLastResortErrorHandlers(options: LastResortOptions = {}): () => void {
  // One reader for this variable, in `shutdown-windows.ts`. It used to be
  // read here with `|| DEFAULT_FORCE_EXIT_MS`, which turned a stated `0` —
  // «stop now» — into five seconds, and fell back to a different number than
  // the other reader did.
  const forceExitAfterMs = options.forceExitAfterMs ?? childShutdownWindowMs(process.env);

  const fatal = (event: 'uncaughtException' | 'unhandledRejection', msg: string, err: unknown): void => {
    emit(60, msg, err);

    // Exiting here would run before every listener registered after this
    // one, and Node would never call them — which is how `__shutdown`
    // stopped running. Hand the window to whoever owns shutdown, and keep
    // the guarantee that the process does end: the timer is unref'd, so it
    // never keeps an otherwise-idle process alive, but it still fires if the
    // owner hangs.
    if (process.listenerCount(event) > 1) {
      const timer = setTimeout(() => {
        emit(60, `No shutdown owner finished within ${forceExitAfterMs}ms — exiting`, err);
        process.exit(1);
      }, forceExitAfterMs);
      timer.unref?.();
      return;
    }

    process.exit(1);
  };

  const onException = (error: Error) => {
    if (isOperationalError(error)) {
      emit(40, 'Uncaught operational exception in fork-worker — letting client recover', error);
      return;
    }
    fatal('uncaughtException', 'Uncaught exception in fork-worker', error);
  };

  const onRejection = (reason: unknown) => {
    if (isOperationalError(reason)) {
      emit(40, 'Unhandled operational rejection in fork-worker — letting client recover', reason);
      return;
    }
    fatal('unhandledRejection', 'Unhandled rejection in fork-worker', reason);
  };

  process.on('uncaughtException', onException);
  process.on('unhandledRejection', onRejection);
  return () => {
    process.removeListener('uncaughtException', onException);
    process.removeListener('unhandledRejection', onRejection);
  };
}

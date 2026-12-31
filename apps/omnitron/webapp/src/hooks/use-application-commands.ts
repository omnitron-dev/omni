import { useState } from 'react';
import { isLostRpcAcknowledgement } from '@omnitron-dev/omnitron/dto/services';
import { RestartIcon, StopIcon, PlayIcon } from 'src/assets/icons';
import { useAccess } from 'src/auth/access';
import { daemon } from 'src/netron/client';
import { changeAppOperation, useProjectStore, type AppOperation } from 'src/stores/project.store';
import { qualifiedAppHandle, type ShownApp } from 'src/utils/app-address';
import { isRpcTimeout } from 'src/utils/rpc-error';

type Target = Pick<ShownApp, 'key' | 'stack' | 'remote' | 'generation'> & { status: string };
export const commands = {
  start: { permission: 'OmnitronDaemon.startApp', label: 'Start', color: 'success', Icon: PlayIcon },
  restart: { permission: 'OmnitronDaemon.restartApp', label: 'Restart', color: 'warning', Icon: RestartIcon },
  stop: { permission: 'OmnitronDaemon.stopApp', label: 'Stop', color: 'error', Icon: StopIcon },
} as const;
type Action = keyof typeof commands;

function available(app: Target): Action[] {
  if (app.remote || !qualifiedAppHandle(app.key)) return [];
  if (app.status === 'stopped' || app.status === 'crashed' || app.status === 'errored') return ['start'];
  return app.status === 'online' || app.status === 'degraded' ? ['restart', 'stop'] : [];
}

export function useApplicationCommands(project: string | null, refresh: () => Promise<void>, blocked: boolean) {
  const { can } = useAccess();
  const [errors, setErrors] = useState(new Map<string, string>());
  const operations = useProjectStore(state => state.appOperations);
  const allowed = (app: Target) => available(app).filter(action => can(commands[action].permission));

  // Notices follow the public deployment, locks follow the underlying runtime.
  const noticeKey = (app: Target) => JSON.stringify([project, app.stack, app.key]);
  const actionError = (key: string, message?: string) => {
    setErrors(previous => {
      const next = new Map(previous);
      if (message) next.set(key, message);
      else next.delete(key);
      return next;
    });
  };

  const run = async (app: Target, action: Action) => {
    const name = app.key;
    const request: AppOperation = { action, generation: app.generation, state: 'pending' };
    if (blocked || !allowed(app).includes(action) || !changeAppOperation(name, undefined, request)) return;
    const current = () => useProjectStore.getState().appOperations.get(name) === request;
    const key = noticeKey(app);
    actionError(key);
    try {
      if (action === 'stop') {
        const result = await daemon.stopApp({ name });
        if (!result.success) {
          if (current()) actionError(key, `Failed to stop ${name}: ${result.error ?? 'the daemon reported failure'}`);
          return;
        }
      } else if (action === 'start') {
        await daemon.startApp({ name });
      } else {
        await daemon.restartApp({ name });
      }
      if (current()) await refresh();
    } catch (reason) {
      if (isRpcTimeout(reason) || isLostRpcAcknowledgement(reason)) {
        if (changeAppOperation(name, request, { ...request, state: 'unconfirmed' })) await refresh();
      } else if (current()) {
        actionError(key, `Failed to ${action} ${name}: ${reason instanceof Error ? reason.message : 'Unknown error'}`);
      }
    } finally {
      changeAppOperation(name, request);
    }
  };

  return {
    allowed, run, noticeKey,
    busy: (app: Target) => !app.remote && operations.has(app.key),
    error: (app: Target) => {
      if (app.remote) return undefined;
      const operation = operations.get(app.key);
      if (operation?.state !== 'unconfirmed') return errors.get(noticeKey(app));
      const notice = `Could not confirm ${operation.action} for ${app.key}. Commands are paused. `;
      if (operation.action === 'restart' && !operation.generation)
        return notice + 'The previous generation is unknown. Check the controller log before taking further action.';
      if (app.status === 'crashed' || app.status === 'errored')
        return notice + 'The process failed. Check the application log and confirm the outcome before retrying.';
      if (operation.action === 'restart') return notice + 'Waiting for a different generation to come online.';
      return notice + (operation.action === 'start' ? 'Waiting for the process to come online.' : 'Waiting for the process to stop.');
    },
    dismiss: (app: Target) => actionError(noticeKey(app)),
  };
}

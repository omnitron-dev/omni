import { Button, CircularProgress, Typography } from '@omnitron-dev/prism/ui';
import type { IStackInfo } from '@omnitron-dev/omnitron/dto/services';
import { DeployIcon, PlayIcon, StopIcon } from 'src/assets/icons';
import { Can } from 'src/auth/access';
import { useProjectStore, type PendingOp } from 'src/stores/project.store';
import { stackCommandCurrent } from 'src/utils/stack-inventory';
import { hasInstalledRecovery, StackRecoveryAction } from './stack-recovery';

/** The inventory and the stack details offer the same next step for the same observation. */
export function StackLifecycleActions({ project, stack, pending, stale, onDeploy, onReviewStop, detailed = false }: {
  project: string;
  stack: IStackInfo;
  pending: PendingOp | null;
  stale: boolean;
  onDeploy: () => void;
  onReviewStop: () => void;
  detailed?: boolean;
}) {
  const transition = pending ?? (stack.status === 'starting' || stack.status === 'stopping' ? stack.status : null);
  if (transition) return <Button size="small" disabled startIcon={<CircularProgress size={14} />}>
    {transition === 'resuming' ? 'Resuming installed apps…' : transition === 'starting' ? 'Starting…' : 'Stopping…'}
  </Button>;

  if (stale) return null;
  const submit = (action: 'startStack' | 'resumeInstalledStack') => {
    const state = useProjectStore.getState();
    if (stackCommandCurrent(state, project, stack)) void state[action](project, stack.name);
  };
  if (hasInstalledRecovery(stack)) return <StackRecoveryAction stack={stack} onResume={() => submit('resumeInstalledStack')} onReviewStop={onReviewStop} />;

  if (stack.status === 'stopped') {
    const needsRelease = stack.config?.release?.mode === 'required' && !stack.selectedRelease;
    const owner = stack.config?.managedOrigin;
    if (needsRelease && stack.type === 'local' && owner) return (
      <Can permission="OmnitronProject.startStack"><Typography variant="caption" color="text.secondary" sx={{ overflowWrap: 'anywhere' }}>
        Deploy from {owner.project}/{owner.stack}
      </Typography></Can>
    );
    return <Can permission="OmnitronProject.startStack">
      <Button size="small" variant={detailed ? 'contained' : 'text'} color="success"
        startIcon={needsRelease ? <DeployIcon /> : <PlayIcon />} onClick={needsRelease ? onDeploy : () => submit('startStack')}>
        {needsRelease ? 'Deploy release…' : 'Start'}
      </Button>
    </Can>;
  }

  return <>
    {!detailed && stack.type !== 'local' && stack.status === 'running' && <Can permission="OmnitronProject.startStack">
      <Button size="small" startIcon={<DeployIcon />} onClick={onDeploy}>Deploy…</Button>
    </Can>}
    <Can permission="OmnitronProject.reviewStackStop">
      <Button size="small" variant={detailed ? 'outlined' : 'text'} startIcon={<StopIcon />} color="error" onClick={onReviewStop}>
        {stack.stopOperation?.phase === 'failed' && !stack.stopOperation.supersededAt ? 'Review retry…' : 'Review stop…'}
      </Button>
    </Can>
  </>;
}

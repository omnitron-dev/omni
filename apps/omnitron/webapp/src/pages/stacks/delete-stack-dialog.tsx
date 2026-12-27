import { useId, useState } from 'react';
import { Button, Dialog, DialogActions, DialogContent, DialogContentText, DialogTitle } from '@omnitron-dev/prism/ui';
import { Alert } from '@omnitron-dev/prism/components/alert';
import type { IStackInfo } from '@omnitron-dev/omnitron/dto/services';
import { useAccess } from 'src/auth/access';
import { useProjectStore } from 'src/stores/project.store';

export function canRemoveStack(stack: IStackInfo) {
  return stack.status === 'stopped' && !(stack.type === 'local' && stack.selectedRelease);
}

/** A poll can replace a public name with a different imported stack during confirmation. */
export function DeleteStackDialog({ project, target, onClose, onDeleted }: {
  project: string;
  target: IStackInfo;
  onClose: () => void;
  onDeleted?: () => void;
}) {
  const title = useId();
  const description = useId();
  const { can } = useAccess();
  const [deleting, setDeleting] = useState(false);
  const blocker = (state: ReturnType<typeof useProjectStore.getState>) => {
    const current = state.stacksByProject[project]?.find(stack => stack.name === target.name);
    if (state.stackReadErrors[project]) return 'The inventory is out of date. Refresh before deleting.';
    if (!current || current.type !== target.type ||
        current.runtimeScope?.project !== target.runtimeScope?.project ||
        current.runtimeScope?.stack !== target.runtimeScope?.stack ||
        current.config?.managedOrigin?.project !== target.config?.managedOrigin?.project ||
        current.config?.managedOrigin?.stack !== target.config?.managedOrigin?.stack)
      return 'The stack has changed or is no longer available.';
    if (state.pendingOps[`${project}/${target.name}`] || current.status !== 'stopped')
      return 'Only a stopped stack with no pending operation can be deleted.';
    return !canRemoveStack(current) ? 'Clear the selected local release before deleting this stack.' : null;
  };
  const blocked = useProjectStore(blocker);
  const confirm = async () => {
    // A store notification can precede the render that disables the button.
    const state = useProjectStore.getState();
    if (deleting || blocker(state) || !can('OmnitronProject.deleteStack')) return;
    setDeleting(true);
    try {
      await state.deleteStack(project, target.name);
    } catch {
      // The store reports the error against this stack after the dialog closes.
      onClose();
      return;
    }
    onClose();
    onDeleted?.();
  };
  if (!can('OmnitronProject.deleteStack')) return null;
  return <Dialog open onClose={() => { if (!deleting) onClose(); }} aria-labelledby={title} aria-describedby={description}>
    <DialogTitle id={title} sx={{ overflowWrap: 'anywhere' }}>Delete stack {target.name}?</DialogTitle>
    <DialogContent aria-busy={deleting}>
      <DialogContentText id={description} sx={{ overflowWrap: 'anywhere' }}>
        This permanently removes the stack and its infrastructure configuration from {project}.
      </DialogContentText>
      {!deleting && blocked && <Alert severity="warning" sx={{ mt: 1 }}>{blocked}</Alert>}
    </DialogContent>
    <DialogActions>
      <Button autoFocus disabled={deleting} onClick={onClose}>Cancel</Button>
      <Button variant="contained" color="error" disabled={!!blocked || deleting} onClick={confirm}>
        {deleting ? 'Deleting…' : 'Delete stack'}
      </Button>
    </DialogActions>
  </Dialog>;
}

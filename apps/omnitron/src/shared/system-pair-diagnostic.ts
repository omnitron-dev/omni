import { observationFailure, pairObservationStages } from './system-pair-observation.js';

// A worker's stderr is private, untrusted and never part of the control protocol.
// Retain only a known source location for a failed operation. Never echo an
// exception, command, argument, path or response from the service account.
const methods = new Set(['bind', 'validate', 'attest', 'stop', 'stopped', 'cold', 'startOwner',
  'startGuardian', 'unclaimed', 'retireEmpty', 'idle', 'forward', 'result', 'stdin']);
const modules = new Set(['systemd-pair', 'systemd-pair-session', 'systemd-pair-transition', 'systemd-pair-worker',
  'systemd-pair-driver', 'systemd-pair-plan', 'service-resident-pair', 'service-record', 'system-guardian-unit',
  'system-guardian-cgroup', 'system-pair-update', 'system-pair-admission', 'system-pair-update-observation', 'system-pair-preservation',
  'system-pair-projects', 'system-pair-handoff', 'systemd-pair-compiler', 'system-pair-compiler', 'runtime-update', 'runtime-update-host',
  'system-pair-forward', 'system-pair-claims', 'system-pair-releases', 'stack-installation',
  'runtime-observation', 'runtime-installation', 'system-pair-children', 'system-pair-compilers',
  'runtime-update-processes', 'runtime-update-cold-controller', 'runtime-restart', 'service-resident-pair-worker']);
export function pairFailureSite(step: unknown, stack: string) {
  const stage = typeof step === 'string' && methods.has(step) ? step : 'worker';
  const lines = stack.slice(0, 8192).split('\n');
  for (const line of lines) {
    const frame = /^ +at .*\/(?:commands|daemon|shared|project)\/([a-z-]{1,48})\.(?:ts|js):([1-9]\d{0,5}):[1-9]\d{0,5}\)?$/.exec(line);
    if (!frame || !modules.has(frame[1]!)) continue;
    const location = stage + ' ' + frame[1] + ':' + frame[2];
    if (step === null && frame[1] === 'system-pair-update') {
      const observation = pairObservationStages.find(value => lines[0] === 'Error: ' + observationFailure(value));
      if (observation) return location + ' [' + observation + ']';
    }
    return location;
  }
  return stage;
}

export const pairJournalRoot = '/var/lib/omnitron-system-pair';

export function knownPairLocation(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = /^([a-zA-Z]{1,32})(?: ([a-z-]{1,48}):([1-9]\d{0,5})(?: \[([a-z-]+)\])?)?$/.exec(value);
  if (!match || match[0] !== value) return false;
  const [, method, module, , observation] = match;
  return (method === 'worker' || methods.has(method!)) && (!module || modules.has(module)) &&
    (!observation || (method === 'worker' && module === 'system-pair-update' &&
      pairObservationStages.some(stage => stage === observation)));
}

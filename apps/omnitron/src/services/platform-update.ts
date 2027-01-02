import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { withKernelFileLock } from '@xec-sh/ops/utils/file-lock';
import { z } from 'zod';
import type { PlatformUpdate } from '../shared/dto/platform-update.js';
import type { StageFenceRecipient } from '../shared/dto/nodes.js';

// Xec opens the same controller journal as the daemon. Only the local
// deployment worker can publish a policy or consume a start request.
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const revision = z.string().regex(/^[0-9a-f]{40}$/);
const time = z.iso.datetime({ precision: 3 });
const request = z.strictObject({ id: z.uuidv4(), nodeId: z.uuid(), review: digest });
const phases = ['ready', 'requested', 'preparing', 'staging', 'checking', 'updating', 'verifying',
  'accepted', 'rolled-back', 'unconfirmed', 'expired'] as const;
const plan = z.strictObject({
  id: z.uuidv4(), nodeId: z.uuid(), from: revision, commit: revision,
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  stacks: z.array(z.string().regex(/^[\w][\w.-]*\/[\w][\w.-]*$/)).max(1000),
  expiresAt: time, policy: digest, source: digest, endpointSha256: digest, sshFingerprint: z.string().min(1),
  initialReceiver: z.strictObject({ previousArtifact: digest, receiverArtifact: digest }).optional(),
});
const record = z.strictObject({ plan, phase: z.enum(phases), updatedAt: time, review: digest });
type Entry = z.infer<typeof record>;
type IO = {
  read: (file: string) => Promise<unknown>;
  write: (file: string, value: unknown) => Promise<void>;
};
const review = (intent: Entry['plan']) => createHash('sha256')
  .update(JSON.stringify(['platform-update@1', intent])).digest('hex');
function view({ plan: p, updatedAt, phase, review: hash }: Entry): PlatformUpdate {
  const { id, nodeId, from, commit, version, stacks, expiresAt } = p;
  return { id, nodeId, from, commit, version, stacks, expiresAt, phase, updatedAt, review: hash };
}

export function platformJournal(home: string, io: IO, now = Date.now) {
  const base = path.join(home, 'platform-updates');
  async function access<T>(site: StageFenceRecipient, update: (old: Entry | null, save: (value: Entry) => Promise<PlatformUpdate>) => Promise<T>) {
    const node = z.uuid().parse(site.nodeId);
    await fs.mkdir(base, { mode: 0o700, recursive: true });
    const stat = await fs.lstat(base);
    if (!stat.isDirectory() || stat.uid !== process.getuid!() || stat.mode & 0o077 || await fs.realpath(base) !== base)
      throw Error('Invalid platform receipt directory');
    const file = path.join(base, node + '.json');
    return withKernelFileLock(file + '.lock', async () => {
      const raw = await io.read(file);
      const old = raw === null ? null : record.parse(raw);
      if (old) {
        const p = old.plan;
        if (p.nodeId !== node || p.endpointSha256 !== site.endpointSha256 || p.sshFingerprint !== site.sshFingerprint ||
            review(p) !== old.review) throw Error('Platform update registration changed');
        if (['ready', 'requested'].includes(old.phase) && Date.parse(p.expiresAt) <= now()) old.phase = 'expired';
      }
      return update(old, async value => {
        const next = record.parse({ ...value, updatedAt: new Date(now()).toISOString() });
        await io.write(file, next);
        return view(next);
      });
    });
  }
  return {
    get: (site: StageFenceRecipient) => access(site, async old => old && view(old)),
    authorizeReceiver: (site: StageFenceRecipient, target: {
      id: string; from: string; commit: string; previousArtifact: string; receiverArtifact: string;
    }) => access(site, async old => {
      const p = old?.plan;
      if (old?.phase !== 'preparing' || !p?.initialReceiver || p.id !== target.id ||
          p.from !== target.from || p.commit !== target.commit ||
          p.initialReceiver.previousArtifact !== target.previousArtifact ||
          p.initialReceiver.receiverArtifact !== target.receiverArtifact)
        throw Error('This receiver is outside the requested platform update');
    }),
    offer: (site: StageFenceRecipient, input: Omit<Entry['plan'], keyof StageFenceRecipient | 'expiresAt'>) =>
      access(site, async (old, save) => {
        if (old && (old.plan.id === input.id || !['accepted', 'rolled-back', 'expired'].includes(old.phase)))
          throw Error('Inspect the existing platform update before another request');
        const p = plan.parse({ ...input, ...site, expiresAt: new Date(now() + 15 * 60_000).toISOString() });
        if (p.from === p.commit || new Set(p.stacks).size !== p.stacks.length) throw Error('Invalid platform target');
        return save({ plan: p, phase: 'ready', updatedAt: '', review: review(p) });
      }),
    start: (site: StageFenceRecipient, data: z.infer<typeof request>, audit: () => Promise<void>) =>
      access(site, async (old, save) => {
        const { nodeId, id, review: hash } = request.parse(data);
        if (!old || nodeId !== site.nodeId || old.plan.id !== id || old.review !== hash || old.phase === 'expired')
          throw Error('Select the current platform update');
        if (old.phase !== 'ready') return view(old);
        await audit();
        if (Date.parse(old.plan.expiresAt) <= now()) throw Error('Platform update expired');
        return save({ ...old, phase: 'requested' });
      }),
    advance: (site: StageFenceRecipient, hash: string, phase: Exclude<PlatformUpdate['phase'], 'ready' | 'requested' | 'expired'>) =>
      access(site, async (old, save) => {
        if (!old || old.review !== hash || old.phase === 'ready' || phases.indexOf(old.phase) >= phases.indexOf('accepted') ||
            (old.phase === 'requested' ? phase !== 'preparing' :
              phase === 'rolled-back' ? !['updating', 'verifying'].includes(old.phase) :
              phase !== 'unconfirmed' && phases.indexOf(phase) !== phases.indexOf(old.phase) + 1))
          throw Error('Platform request is not available for this step');
        return save({ ...old, phase });
      }),
  };
}

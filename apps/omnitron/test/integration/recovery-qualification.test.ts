import { execFile, execFileSync } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { chmod, mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, it, expect, vi } from 'vitest';
import { sql } from 'kysely';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import type { ExecutionService } from '../../src/execution/execution.service.js';
import { stableJson } from '../../src/shared/canonical-json.js';
import type { PipelineDef } from '../../src/shared/dto/pipelines.js';
import { PipelineService } from '../../src/services/pipeline.service.js';
import { installedRecoveryCommand, qualifyRecoveryOnHost, recoveryQualificationDefinition, recoveryPolicyPath, recoveryProbePath, readRecoveryQualificationProbe, readRecoveryStaticIndex,
  validateRecoveryQualification, type RecoveryQualificationExpected } from '../../src/services/recovery-qualification.js';
import { createPipelineTestDatabase } from '../fixtures/pipeline-database.js';
import { loadRelease } from '../../src/release/load.js';
import { loadIssuedRecoverySources } from '../../src/project/recovery-sources.js';
import { stageRecoveryInputs } from '../../src/services/recovery-inputs.js';
import { readRecoveryQualificationRelease } from '../../src/services/recovery-qualification.js';
import { exercise } from '../../data/operations/recovery-qualification.js';
import { recoveryHistory } from '../../data/operations/recovery-observations.js';

const exec = promisify(execFile);
const hex = (s: string) => createHash('sha256').update(s).digest('hex');
function fixture(): RecoveryQualificationExpected {
  const release = (id: string) => ({ id, commit: hex(id).slice(0, 40), tree: hex(id + 'tree').slice(0, 40),
    manifestSha256: hex(id + 'manifest'), artifacts: { ledger: hex(id + 'ledger') }, staticsIndexSha256: hex(id + 'statics') });
  return { project: 'fixture', stack: 'prod', nodeId: 'live', incumbent: release('previous'), candidate: release('candidate'),
    recovery: release('recovery'), addedMigrations: ['migrations/219.ts', 'migrations/220.ts'],
    probe: { commit: hex('probe').slice(0, 40), sha256: hex('probe'), image: 'sha256:' + hex('image'), recordSets: ['award'] } };
}
describe('native recovery qualification', () => {
  it('retries a lost candidate reply in a fresh return process using the same SQLite ledger', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'omni-replay-'));
    try {
      const spec = fixture();
      spec.probe = { ...spec.probe, runner: 'xec', recordSets: ['awards'], replayRecordSet: 'awards' };
      const runtime = { platform: 'linux', arch: 'x64', executableSha256: hex('node') };
      const roles = Object.fromEntries(['candidate', 'incumbent', 'recovery'].map(role => {
        const manifest = { builtWith: { target: runtime }, migrations: { 'main/218.sql': hex('source') }, artifacts: [] };
        return [role, { root: '/' + role, manifest, history: recoveryHistory(manifest) }];
      }));
      const code = await readFile(new URL('../fixtures/recovery-qualification/app.cjs', import.meta.url), 'utf8');
      const observed = new Map<string, { key: string; recordId: string; size: number }>();
      type Phase = { scenario: string; phase: string; releaseId: string; replay?: { key: string; recordSet: string } };
      // Substitute only the transport. Each phase opens the persisted database
      // in its own application process, with a fresh directory per scenario.
      const transport = async (args: string[], options?: { request?: Phase }) => {
        if (args[0] === 'image') return JSON.stringify({ Id: spec.probe.image, Os: 'linux', Architecture: 'amd64' });
        if (args.includes('/runtime.mjs')) return JSON.stringify(runtime);
        const request = options?.request;
        if (!request) return '';
        const { phase, scenario, releaseId, replay } = request;
        const dir = path.join(root, scenario);
        for (const sub of ['state', 'input/statics', 'tmp']) await mkdir(path.join(dir, sub), { recursive: true });
        await writeFile(path.join(dir, 'input/statics/index.html'), releaseId);
        const app = path.join(dir, 'tmp/app.cjs');
        await writeFile(app, 'const ROLE=' + JSON.stringify(releaseId) + ';\n' + code);
        const raw = execFileSync(process.execPath, ['--no-warnings', app], { input: JSON.stringify(request), timeout: 15_000 });
        if (replay) {
          expect(Object.keys(replay).sort()).toEqual(['key', 'recordSet']);
          const result = JSON.parse(raw.toString());
          observed.set(phase, { key: replay.key, recordId: result.verification.replay.recordId,
            size: Object.keys(result.records.awards).length });
        }
        return raw;
      };
      const receipt = await exercise(spec, roles, '/probe.ts', transport, new AbortController().signal);
      expect(receipt.phases).toHaveLength(10);
      expect([...observed.keys()]).toEqual(['candidate-write', 'recovery-read', 'recovery-write', 'recovery-replay']);
      expect(observed.get('candidate-write')?.size).toBe(2);
      expect(observed.get('recovery-read')).toEqual(observed.get('candidate-write'));
      expect(observed.get('recovery-write')?.size).toBe(3);
      expect(observed.get('recovery-replay')).toEqual(observed.get('recovery-write'));
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('admits a single pending migration and limits the runner to installed protocols', () => {
    const spec = fixture();
    expect(() => validateRecoveryQualification({ ...spec, addedMigrations: spec.addedMigrations.slice(0, 1) })).not.toThrow();
    expect(() => validateRecoveryQualification({ ...spec, addedMigrations: [] })).toThrow('ordered migration additions');
    expect(() => validateRecoveryQualification({ ...spec, probe: { ...spec.probe, runner: 'xec' } })).not.toThrow();
    const replay = { ...spec.probe, replayRecordSet: 'award' };
    expect(() => validateRecoveryQualification({ ...spec, probe: replay })).toThrow('replay must target');
    expect(() => validateRecoveryQualification({ ...spec, probe: { ...replay, runner: 'xec' } })).not.toThrow();
    expect(() => validateRecoveryQualification({ ...spec, probe: { ...replay, runner: 'xec', replayRecordSet: 'missing' } }))
      .toThrow('replay must target');
    expect(() => validateRecoveryQualification({ ...spec, probe: { ...spec.probe, runner: 'shell' } } as unknown as RecoveryQualificationExpected))
      .toThrow('unexpected qualification request fields');
  });
  it('binds an admitted run to its pinned graph, host fingerprint and every release byte identity', async () => {
    const spec = fixture(), db = createPipelineTestDatabase();
    const phases = ['full/baseline', 'full/candidate-write', 'full/recovery-read', 'full/recovery-write', 'full/recovery-replay',
      'full/recovery-restart', 'partial/baseline', 'partial/candidate-partial', 'partial/recovery-complete', 'partial/recovery-repeat'];
    // A test execution adapter supplies the simulated receiver reply. Real checks inside the worker
    // are exercised separately. Identical stdout from a substituted command must never open admission.
    const receipt = { protocol: 2, challenge: 'f'.repeat(48), phases: phases.map(phase => ({ phase, sha256: hex(phase) })),
      inputs: hex(stableJson(spec)) };
    const execute = vi.fn(async (command: { args: string[] }) => ({ exitCode: 0, stderr: '', duration: 1,
      stdout: JSON.stringify({ ok: true, data: { ...receipt, verifier: command.args[3] } }) }));
    const service = new PipelineService(db, createNullLogger(), { execute } as unknown as ExecutionService);
    const nodes = ['live', 'qa'].map((id, i) => ({ id, isLocal: false, host: '192.0.2.' + (i + 1),
      sshPort: 22, sshUser: 'qa', createdAt: '2020-01-01T00:00:00Z' }));
    let qaPin = 'B', livePin = 'A';
    service.configure({ getNode: id => nodes.find(node => node.id === id) as never, nodeToSshTarget: async node =>
      ({ host: node.host, port: node.sshPort, username: node.sshUser, expectedHostFingerprint: 'SHA256:' + (node.id === 'qa' ? qaPin : livePin).repeat(43) }) });
    async function complete(def: PipelineDef) {
      const registered = await service.createPipeline(def);
      const prepared = await service.prepareRun({ id: registered.id, runId: randomUUID(), expectedRevision: registered.revision }, 'owner');
      await service.startRun({ runId: prepared.id, expectedDigest: prepared.review!.digest }, 'owner');
      await vi.waitFor(async () => expect((await service.getRunStatus(prepared.id))?.status).toBe('success'));
      return prepared.id;
    }
    try {
      const def = await service.recoveryQualificationDefinition(spec, 'qa');
      const run = await complete(def);
      expect((await service.getRunStatus(run))?.activity).toEqual({ kind: 'rehearsal', project: spec.project, stack: spec.stack,
        nodeId: spec.nodeId, releaseId: spec.candidate.id, manifestSha256: spec.candidate.manifestSha256,
        recoveryReleaseId: spec.recovery.id, recoveryManifestSha256: spec.recovery.manifestSha256, probeCommit: spec.probe.commit });
      expect(spec.probe.commit).not.toBe(spec.candidate.commit);
      expect((await service.listRuns()).find(row => row.id === run)?.activity).toMatchObject({ probeCommit: spec.probe.commit });
      await db.updateTable('pipeline_runs').set({ admission: sql`json_remove(admission, '$.activity.probeCommit')` }).where('id', '=', run).execute();
      const prior = new PipelineService(db, createNullLogger(), { execute } as unknown as ExecutionService);
      try {
        await prior.initialize();
        expect((await prior.getRunStatus(run))?.activity).toMatchObject({ probeCommit: spec.probe.commit });
      } finally { await prior.dispose(); }
      await db.updateTable('pipeline_runs').set({ admission: sql`json_remove(admission, '$.activity')` }).where('id', '=', run).execute();
      const reader = new PipelineService(db, createNullLogger(), { execute } as unknown as ExecutionService);
      reader.configure({} as never, undefined, { assertLifecycle() {}, projects: { projectConfigurations: () => [],
        resolvePipelineRelease: async () => { throw Error('No execution while reading'); } } });
      await reader.initialize();
      expect((await reader.listWorkspace({ project: spec.project, stack: spec.stack, activityOnly: true })).runs)
        .toMatchObject([{ id: run, activity: { kind: 'rehearsal', manifestSha256: spec.candidate.manifestSha256, probeCommit: spec.probe.commit } }]);
      expect((await reader.listWorkspace({ project: spec.project, stack: 'other', activityOnly: true })).runs).toEqual([]);
      await reader.dispose();
      const requested = await installedRecoveryCommand(def.steps[0]!);
      expect(requested.spec).toEqual(spec);
      expect(execute).toHaveBeenCalledWith(expect.objectContaining({ command: 'omnitron', args: requested.args, shell: false, adapter: 'ssh' }));
      expect(requested.args).toEqual(['pipeline', 'qualify-recovery', '--json', expect.stringMatching(/^[a-f0-9]{64}$/), Buffer.from(stableJson(spec)).toString('base64url')]);
      const { verifier, encoded } = requested;
      const packageFiles = await Promise.all(['../../src/services/recovery-qualification.ts',
        '../../data/operations/recovery-qualification.js', '../../data/operations/recovery-input-store.js',
        '../../data/operations/recovery-observations.js', '../../data/operations/runtime-identity.js',
        '../../data/operations/tar-members.js'].map(async file =>
        createHash('sha256').update(await readFile(new URL(file, import.meta.url))).digest('hex')));
      const packages = await Promise.all(['@xec-sh/core', 'tar'].map(async name => [name,
        createHash('sha256').update(await readFile(new URL(import.meta.resolve(name + '/package.json')))).digest('hex')]));
      const reviewers = await Promise.all(['../../src/project/recovery-transcript.ts', '../../src/shared/canonical-json.ts']
        .map(async file => createHash('sha256').update(await readFile(new URL(file, import.meta.url))).digest('hex')));
      expect(verifier).toBe(hex(stableJson({ protocol: 4, receiver: packageFiles[0], reviewers, files: packageFiles.slice(1), packages })));
      await expect(qualifyRecoveryOnHost('0'.repeat(64), encoded)).rejects.toThrow('verifier differs');
      const unreviewed = Buffer.from(stableJson({ ...spec, command: '/example' })).toString('base64url');
      await expect(qualifyRecoveryOnHost(verifier, unreviewed)).rejects.toThrow('unexpected qualification request fields');
      await expect(qualifyRecoveryOnHost(verifier, encoded + '=')).rejects.toThrow('invalid encoded');
      if (process.platform !== 'linux') await expect(qualifyRecoveryOnHost(verifier, encoded)).rejects.toThrow('Linux QA node');
      const evidence = await service.inspectRecoveryQualification(run, spec);
      expect(evidence).toMatch(/^[a-f0-9]{64}$/);
      expect(await service.inspectRecoveryQualification(run, spec)).toBe(evidence);
      await expect(service.inspectRecoveryQualification(randomUUID(), spec)).rejects.toThrow('approved');
      for (const changed of [
        { ...spec, probe: { ...spec.probe, commit: spec.candidate.commit } },
        { ...spec, candidate: { ...spec.candidate, artifacts: { ledger: hex('swapped') } } },
        { ...spec, recovery: { ...spec.recovery, staticsIndexSha256: hex('other-portal') } },
        { ...spec, addedMigrations: [...spec.addedMigrations].reverse() },
      ]) await expect(service.inspectRecoveryQualification(run, changed)).rejects.toThrow('approved run');
      await expect(service.recoveryQualificationDefinition(spec, 'live')).rejects.toThrow('separate enrolled');
      await expect(service.recoveryQualificationDefinition({ ...spec,
        recovery: { ...spec.recovery, artifacts: { ...spec.candidate.artifacts } } }, 'qa')).rejects.toThrow('identical application');
      qaPin = 'C';
      await expect(service.inspectRecoveryQualification(run, spec)).rejects.toThrow('approved run');
      qaPin = 'B';
      for (const [index, changed] of [
        { run: 'true' },
        { run: '/usr/bin/python3 -I -B -c historical-body' },
        { kind: 'xec', run: 'console.log(0)' },
      ].entries()) {
        await expect(complete({ ...def, name: 'substituted-' + index,
          steps: [{ ...def.steps[0]!, ...changed } as PipelineDef['steps'][number]] })).rejects.toThrow(/QA command/);
      }
      livePin = 'D';
      await expect(complete({ ...def, name: 'changed-live-endpoint' })).rejects.toThrow('different QA or production endpoint');
      livePin = 'A';
      expect(execute).toHaveBeenCalledTimes(1);
      receipt.protocol = 1;
      const current = (await service.getRunStatus(run))!;
      const prepared = await service.prepareRun({ id: current.pipelineId, runId: randomUUID(), expectedRevision: current.review!.definitionRevision }, 'owner');
      const legacy = prepared.id;
      await service.startRun({ runId: legacy, expectedDigest: prepared.review!.digest }, 'owner');
      await vi.waitFor(async () => expect((await service.getRunStatus(legacy))?.status).toBe('success'));
      await expect(service.inspectRecoveryQualification(legacy, spec)).rejects.toThrow('incomplete native qualification receipt');
      qaPin = 'A';
      await expect(service.inspectRecoveryQualification(run, spec)).rejects.toThrow('shares the production endpoint');
    } finally { await service.dispose(); await db.destroy(); }
  });

  it('refuses an incompatible installed verifier through the operator CLI before opening the input store', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'omni-incompatible-qa-'));
    try {
      const cli = fileURLToPath(new URL('../../src/cli/omnitron.ts', import.meta.url));
      const encoded = Buffer.from(stableJson(fixture())).toString('base64url');
      await expect(exec(process.execPath, ['--import', 'tsx', cli, 'pipeline', 'qualify-recovery', '--json', '0'.repeat(64), encoded], {
        env: { ...process.env, HOME: home }, timeout: 20_000,
      })).rejects.toMatchObject({ code: 1, stdout: '', stderr: expect.stringContaining('verifier differs from the controller') });
    } finally { await rm(home, { recursive: true, force: true }); }
  });

  it.each([[1, 'sha1'], [2, 'sha1'], [3, 'sha1'], [3, 'sha256']] as const)(
    'stages the reviewed protocol %i Git probe (%s) in a detached checkout and rejects unrelated changes', async (protocol, format) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'omni-probe-source-'));
    const git = async (...args: string[]) => (await exec('git', ['-c', 'user.name=Test', '-c', 'user.email=test@invalid', ...args], { cwd: root })).stdout.trim();
    try {
      await git('init', '-q', '--object-format=' + format);
      await mkdir(path.join(root, '.omnitron'));
      await writeFile(path.join(root, recoveryPolicyPath), JSON.stringify({ protocol: 1, image: 'sha256:' + hex('base'), recordSets: ['award'] }));
      await git('add', recoveryPolicyPath);
      await git('commit', '-qm', 'candidate');
      const candidate = await git('rev-parse', 'HEAD');
      await git('checkout', '--detach', candidate);
      const runner = protocol === 1 ? undefined : 'xec';
      const filePath = recoveryProbePath(runner);
      const code = runner ? 'const result: string = "probe"; process.stdout.write(result);' : 'print("probe")';
      await mkdir(path.dirname(path.join(root, filePath)));
      const recordSets = runner ? ['award', 'orders', 'claims'] : ['award'];
      const replayRecordSet = protocol === 3 ? 'orders' : undefined;
      await writeFile(path.join(root, recoveryPolicyPath), JSON.stringify({ protocol, image: 'sha256:' + hex('image'), recordSets, replayRecordSet }));
      await writeFile(path.join(root, filePath), code);
      await git('add', '.'); await git('commit', '-qm', 'reviewed probe');
      const reviewed = await git('rev-parse', 'HEAD');
      await writeFile(path.join(root, filePath), 'working tree is deliberately different');
      const probe = await readRecoveryQualificationProbe(root, candidate, reviewed);
      if (format === 'sha256') {
        expect(reviewed).toHaveLength(64);
        await expect(readRecoveryQualificationProbe(root, candidate.slice(0, 40), reviewed.slice(0, 40)))
          .rejects.toThrow(/project Git format/);
      }
      expect(probe).toMatchObject({ commit: reviewed, recordSets });
      expect(probe.sha256).toBe(hex(code));
      expect(probe.runner).toBe(runner);
      expect(probe.replayRecordSet).toBe(replayRecordSet);
      if (protocol === 3) {
        const policy = JSON.stringify({ protocol, image: 'sha256:' + hex('image'), recordSets, replayRecordSet });
        for (const field of ['"protocol":2', '"replayRecordSet":"claims"']) {
          await writeFile(path.join(root, recoveryPolicyPath), '{' + field + ',' + policy.slice(1));
          await git('commit', '-qm', 'ambiguous policy', '--', recoveryPolicyPath);
          await expect(readRecoveryQualificationProbe(root, candidate, await git('rev-parse', 'HEAD')))
            .rejects.toThrow('Duplicate JSON key');
        }
        await git('checkout', '--detach', reviewed);
      }
      const store = path.join(await realpath(root), 'releases'), spec = fixture();
      spec.probe = probe;
      for (const role of ['incumbent', 'candidate', 'recovery'] as const) {
        const id = spec[role].id, dir = path.join(store, id);
        await mkdir(path.join(dir, 'artifacts'), { recursive: true });
        await mkdir(path.join(dir, 'statics'));
        await writeFile(path.join(dir, 'statics/index.html'), role);
        await writeFile(path.join(dir, 'artifacts/ledger-1.tar.gz'), role);
        const source = { repo: '/test/fixture', commit: candidate, onRemote: true };
        const manifest = { id, project: source, omni: source, artifacts: [{ app: 'ledger', version: '1', bytes: role.length, sha256: hex(role) }],
          statics: { stack: 'prod', dir: 'public', files: 1, bytes: role.length }, gates: [], builtWith: { omnitron: '1.0.0', packages: [] } };
        await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
        spec[role] = await readRecoveryQualificationRelease(await loadRelease(id, store), root);
      }
      const detached = await mkdtemp(path.join(os.tmpdir(), 'omni-issued-source-'));
      try {
        const sourceRoot = await realpath(detached);
        await git('worktree', 'add', '--detach', sourceRoot, candidate);
        const pointer = (role: 'incumbent' | 'candidate' | 'recovery') => ({ storeRoot: store, sourceRoot, manifestSha256: spec[role].manifestSha256 });
        const stores = { incumbent: pointer('incumbent'), candidate: pointer('candidate'), recovery: pointer('recovery') };
        const selected = { release: spec.incumbent.id, manifestSha256: spec.incumbent.manifestSha256 };
        const open = (input = stores) => loadIssuedRecoverySources(input, root, selected, spec.candidate.id, spec.recovery.id);
        expect((await open()).map(source => source.release.manifestSha256))
          .toEqual([spec.incumbent.manifestSha256, spec.candidate.manifestSha256, spec.recovery.manifestSha256]);
        await expect(open({ ...stores, incumbent: stores.candidate })).rejects.toThrow('selected manifest');
        await expect(open({ ...stores, recovery: stores.candidate })).rejects.toThrow('manifest changed');
        await writeFile(path.join(sourceRoot, 'unexpected'), 'new file');
        await expect(open()).rejects.toThrow('immutable commit');
      } finally { await rm(detached, { recursive: true, force: true }); }
      const file = path.join(store, 'pipeline.json');
      const definition = await recoveryQualificationDefinition(spec, 'qa', {
        getNode: id => ({ id, host: id, isLocal: false, sshPort: 22, sshUser: 'test', createdAt: '2020-01-01' }) as never,
        nodeToSshTarget: async node => ({ host: node.host, port: 22, username: 'test',
          expectedHostFingerprint: 'SHA256:' + (node.id === 'qa' ? 'X' : 'Y').repeat(43) }),
      });
      await writeFile(file, JSON.stringify(definition));
      const home = path.join(await realpath(root), 'qa-home'); await mkdir(home);
      vi.stubEnv('HOME', home);
      try {
        const stage = await stageRecoveryInputs(file, store, root);
        expect(await readFile(path.join(stage.root, probe.sha256), 'utf8')).toBe(code);
        expect(await stageRecoveryInputs(file, store, root)).toEqual(stage);
        const blob = path.join(stage.root, hex('recovery'));
        expect(await readFile(blob, 'utf8')).toBe('recovery');
        await chmod(blob, 0o600); await writeFile(blob, 'tampered');
        await expect(stageRecoveryInputs(file, store, root)).rejects.toThrow('damaged');
      } finally { vi.unstubAllEnvs(); }
      const other = recoveryProbePath(runner ? undefined : 'xec');
      await mkdir(path.dirname(path.join(root, other)), { recursive: true });
      await writeFile(path.join(root, other), code); await git('add', other); await git('commit', '-qm', 'change a second executable');
      await expect(readRecoveryQualificationProbe(root, candidate, await git('rev-parse', 'HEAD'))).rejects.toThrow('other project files');
      const statics = path.join(root, 'public'); await mkdir(statics); await writeFile(path.join(statics, 'index.html'), 'hi');
      expect((await readRecoveryStaticIndex(statics)).index['index.html']).toEqual({ bytes: 2, sha256: hex('hi') });
      await symlink(path.join(root, other), path.join(statics, 'linked'));
      await expect(readRecoveryStaticIndex(statics)).rejects.toThrow('symbolic link');
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});

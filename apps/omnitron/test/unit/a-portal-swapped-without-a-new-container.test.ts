/** Exercise the actual receiver lock and filesystem on both macOS and Linux. */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { selectDirectGatewayBuild } from '../../src/infrastructure/gateway-static-selector.js';
import { withKernelFileLock } from '@xec-sh/ops/utils/file-lock';
import { carryForwardScript, gatewayStaticLinkName, GATEWAY_MOUNTS_COMMAND, readGatewayMounts } from '../../src/services/static-carry-forward.js';

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function root(): string {
  const r = realpathSync(mkdtempSync(join(tmpdir(), 'gw-link-')));
  roots.push(r);
  return r;
}

const hex = (n: number) => n.toString(16).padStart(16, '0');

function build(r: string, n: number, assets: string[] = ['app.js']): string {
  const dir = join(r, hex(n));
  mkdirSync(join(dir, 'assets'), { recursive: true });
  for (const a of assets) writeFileSync(join(dir, 'assets', a), a);
  writeFileSync(join(dir, 'index.html'), '<!doctype html>');
  return dir;
}

const run = (script: string) => execFileSync('bash', ['-c', script], { encoding: 'utf8' }).trim();

const GNU = ['/opt/homebrew/opt/coreutils/libexec/gnubin', '/usr/local/opt/coreutils/libexec/gnubin'].find((d) =>
  existsSync(join(d, 'mv')),
);

describe('direct publication through the installed gateway command', () => {
  const link = gatewayStaticLinkName('sample', 'test');

  it('reviews a first publication and an immutable build without writing to the gateway', async () => {
    const r = join(root(), 'gateway');
    await expect(selectDirectGatewayBuild(r, link)).resolves.toEqual({ link, mode: 'direct' });
    expect(existsSync(r)).toBe(false);
    mkdirSync(r, { mode: 0o755 });
    const served = build(r, 1);
    symlinkSync(hex(1), join(r, link));
    chmodSync(served, 0o555);
    try {
      await expect(selectDirectGatewayBuild(r, link)).resolves.toEqual({ link, mode: 'direct' });
      expect(readdirSync(r).sort()).toEqual([hex(1), link]);
      expect(readlinkSync(join(r, link))).toBe(hex(1));
    } finally { chmodSync(served, 0o755); }
  });

  it.skipIf(!process.getuid?.())('refuses a readable gateway that the service cannot publish into before a stop', async () => {
    const r = root();
    build(r, 1);
    symlinkSync(hex(1), join(r, link));
    chmodSync(r, 0o555);
    try {
      await expect(selectDirectGatewayBuild(r, link)).rejects.toMatchObject({ code: 'EACCES' });
      expect(readlinkSync(join(r, link))).toBe(hex(1));
      expect(existsSync(join(r, '.gateway-locks'))).toBe(false);
    } finally { chmodSync(r, 0o700); }
  });

  it.skipIf(!process.getuid?.())('checks creation and reopening of the selector lock without repairing permissions', async () => {
    const r = root(), locks = join(r, '.gateway-locks'), file = join(locks, 'live-sample-test.lock');
    mkdirSync(locks, { mode: 0o500 });
    try {
      await expect(selectDirectGatewayBuild(r, link)).rejects.toMatchObject({ code: 'EACCES' });
      expect(existsSync(file)).toBe(false);
    } finally { chmodSync(locks, 0o700); }
    writeFileSync(file, '', { mode: 0o400 });
    await expect(selectDirectGatewayBuild(r, link)).rejects.toMatchObject({ code: 'EACCES' });
    expect(lstatSync(file).mode & 0o777).toBe(0o400);
  });

  it('refuses a redirected lock directory or file during review', async () => {
    const r = root(), locks = join(r, '.gateway-locks');
    symlinkSync(root(), locks);
    await expect(selectDirectGatewayBuild(r, link)).rejects.toThrow(/Unsafe gateway lock directory/);
    unlinkSync(locks);
    mkdirSync(locks, { mode: 0o700 });
    symlinkSync(join(r, 'missing'), join(locks, 'live-sample-test.lock'));
    await expect(selectDirectGatewayBuild(r, link)).rejects.toThrow(/Unsafe gateway lock file/);
  });

  it('publishes relatively and swaps atomically without leaving temporaries', async () => {
    const r = root();
    for (const n of [1, 2]) {
      build(r, n);
      await selectDirectGatewayBuild(r, link, hex(n));
      expect(lstatSync(join(r, link)).isSymbolicLink()).toBe(true);
      expect(readlinkSync(join(r, link))).toBe(hex(n));
      expect(existsSync(join(r, link, 'index.html'))).toBe(true);
    }
    expect(readdirSync(r).filter(n => n.startsWith('.'))).toEqual(['.gateway-locks']);
  });

  it('refuses both a partial adoption and a direct write queued before adoption', async () => {
    const r = root(), live = 'live-sample-test';
    build(r, 1);
    build(r, 2);
    await selectDirectGatewayBuild(r, link, hex(1));
    await expect(selectDirectGatewayBuild(r, link)).resolves.toMatchObject({ mode: 'direct' });
    let pending!: Promise<unknown>;
    await withKernelFileLock(join(r, '.gateway-locks', live + '.lock'), async () => {
      pending = selectDirectGatewayBuild(r, link, hex(2));
      symlinkSync('routes-sample-test/accepted', join(r, live));
    });
    await expect(pending).rejects.toThrow(/handoff/);
    expect(readlinkSync(join(r, link))).toBe(hex(1));
    unlinkSync(join(r, link));
    symlinkSync(live + '/portal', join(r, link));
    await expect(selectDirectGatewayBuild(r, link)).rejects.toThrow(/handoff/);
    await expect(selectDirectGatewayBuild(r, link, hex(2))).rejects.toThrow(/handoff/);
    expect(readlinkSync(join(r, link))).toBe(live + '/portal');
  });

  it('refuses a foreign target, a symlinked build or a missing directory', async () => {
    const r = root();
    build(r, 1);
    symlinkSync(hex(1), join(r, hex(2)));
    await expect(selectDirectGatewayBuild(r, link, hex(2))).rejects.toThrow(/Unsafe/);
    await expect(selectDirectGatewayBuild(r, link, hex(3))).rejects.toThrow();
    await expect(selectDirectGatewayBuild(r, '../current-sample-test', hex(1))).rejects.toThrow();
    symlinkSync('../unexpected', join(r, link));
    await expect(selectDirectGatewayBuild(r, link, hex(1))).rejects.toThrow();
    expect(readlinkSync(join(r, link))).toBe('../unexpected');
  });
});

describe('what the node is asked about its gateways', () => {
  /**
   * A `docker` that answers from fixtures, so the real command runs.
   *
   * The first version of this case asserted that the command CONTAINED
   * `readlink -f` — and a plant that deleted the answer and echoed the mount
   * source again left it green, because the string was still further up. An
   * assertion about the text of a script is not an assertion about what the
   * script says.
   */
  function fakeDocker(containers: Array<{ id: string; running: boolean; src: string; project: string; stack: string }>) {
    const dir = root();
    const bin = join(dir, 'docker');
    const cases = containers
      .map(
        (c) => `      ${c.id}) case "$FMT" in
        *Mounts*) echo ${JSON.stringify(c.src)} ;;
        *State.Running*) echo ${c.running ? 'true' : 'false'} ;;
        *omnitron.project*) echo ${JSON.stringify(c.project)} ;;
        *omnitron.stack*) echo ${JSON.stringify(c.stack)} ;;
      esac ;;`,
      )
      .join('\n');
    writeFileSync(
      bin,
      `#!/bin/bash
if [ "$1" = "ps" ]; then ${containers.map((c) => `echo ${c.id}`).join('; ')}; exit 0; fi
if [ "$1" = "inspect" ]; then
  FMT="$3"; ID="$4"
  case "$ID" in
${cases}
  esac
  exit 0
fi
`,
      { mode: 0o755 },
    );
    return dir;
  }

  const ask = (dir: string, cwd: string) =>
    execFileSync('bash', ['-c', GATEWAY_MOUNTS_COMMAND], {
      encoding: 'utf8',
      cwd,
      env: { ...process.env, PATH: [dir, GNU, process.env['PATH']].filter(Boolean).join(':') },
    });

  it('answers with each gateway’s own link target, not the mount they share', async () => {
    const r = root();
    build(r, 1);
    build(r, 2);
    await selectDirectGatewayBuild(r, gatewayStaticLinkName('sample', 'test'), hex(1));
    await selectDirectGatewayBuild(r, gatewayStaticLinkName('sample', 'prod'), hex(2));

    const docker = fakeDocker([
      { id: 'c1', running: true, src: r, project: 'sample', stack: 'test' },
      { id: 'c2', running: false, src: r, project: 'sample', stack: 'prod' },
    ]);
    const { serving, mounted } = readGatewayMounts(ask(docker, r));

    // The mount `r` is the same for both; only the links tell them apart.
    expect(serving).toEqual([join(r, hex(1))]);
    expect(mounted.sort()).toEqual([join(r, hex(1)), join(r, hex(2))].sort());
    expect(mounted, 'it answered with the shared root').not.toContain(r);
  });

  it('falls back to the mount for a gateway that has no link yet', () => {
    const r = root();
    const only = build(r, 1);
    const docker = fakeDocker([{ id: 'c1', running: true, src: only, project: 'sample', stack: 'test' }]);

    const { serving } = readGatewayMounts(ask(docker, r));

    // The first deployment, and every gateway still mounting a build
    // directory: the source IS the build, and the answer is unchanged.
    expect(serving).toEqual([only]);
  });

  it('retains an older directly mounted build when a new deployment prunes releases', () => {
    const r = root();
    const legacy = build(r, 1, ['still-needed.js']);
    utimesSync(legacy, 1, 1);
    const fresh = build(r, 2, ['new.js']);
    const docker = fakeDocker([{ id: 'c1', running: true, src: legacy, project: 'sample', stack: 'test' }]);
    const mounts = readGatewayMounts(ask(docker, r));

    run(carryForwardScript({ root: r, fresh, ...mounts, keep: 1 }));

    expect(existsSync(join(legacy, 'index.html')), 'pruned the directory still mounted by nginx').toBe(true);
    expect(existsSync(join(fresh, 'assets/still-needed.js'))).toBe(true);
  });

  it('spells the link with the one function that spells it anywhere', () => {
    expect(GATEWAY_MOUNTS_COMMAND).toContain(gatewayStaticLinkName('$proj', '$stk'));
  });

  it('falls back to the source for a gateway that has no link yet', () => {
    // The first deployment, and every gateway still mounting a build
    // directory. `readGatewayMounts` reads absolute paths either way.
    const { serving, mounted } = readGatewayMounts('true /opt/omnitron/stack-static/gateway/0000000000000001');
    expect(serving).toEqual(['/opt/omnitron/stack-static/gateway/0000000000000001']);
    expect(mounted).toEqual(serving);
  });
});

describe('the carry-forward and the prune, once the answer is a link target', () => {
  it('carries the assets of the build the link points at', () => {
    const r = root();
    const served = build(r, 1, ['old-chunk.js']);
    const fresh = build(r, 2, ['new-chunk.js']);

    run(carryForwardScript({ root: r, fresh, serving: [served], mounted: [served], keep: 5 }));

    // A tab opened before the deployment asks for `old-chunk.js` and gets it.
    expect(existsSync(join(fresh, 'assets', 'old-chunk.js'))).toBe(true);
  });

  it('carries NOTHING when it is handed the root instead — the failure this had to avoid', () => {
    const r = root();
    build(r, 1, ['old-chunk.js']);
    const fresh = build(r, 2, ['new-chunk.js']);

    // What a command reading the mount SOURCE would now produce.
    const said = run(carryForwardScript({ root: r, fresh, serving: [r], mounted: [r], keep: 5 }));

    expect(said).toContain('carried 0 from 0 build(s)');
    expect(existsSync(join(fresh, 'assets', 'old-chunk.js')), 'it found something under a root').toBe(false);
  });

  it('keeps the build the link points at even when it is not among the newest', () => {
    const r = root();
    // Six older builds and a fresh one: the link points at the OLDEST, which
    // is what a rollback looks like — `ls -1dt` sorts by mtime, so the wanted
    // build is exactly the one «newest 5» would drop.
    const rolledBackTo = build(r, 1);
    for (let n = 2; n <= 7; n++) build(r, n);
    const fresh = build(r, 8);

    run(carryForwardScript({ root: r, fresh, serving: [rolledBackTo], mounted: [rolledBackTo], keep: 5 }));

    expect(existsSync(rolledBackTo), 'the rollback target was pruned out from under the link').toBe(true);
  });

  it('holds both stacks’ targets when two share a node', () => {
    const r = root();
    const testBuild = build(r, 1);
    const prodBuild = build(r, 2);
    for (let n = 3; n <= 9; n++) build(r, n);
    const fresh = build(r, 10);

    run(carryForwardScript({ root: r, fresh, serving: [testBuild], mounted: [testBuild, prodBuild], keep: 5 }));

    expect(existsSync(testBuild)).toBe(true);
    expect(existsSync(prodBuild), 'the other stack’s build was removed by this stack’s deployment').toBe(true);
  });

  it('protects both serving and return routes from the existing cleanup job', () => {
    const r = root();
    for (const n of [1, 2, 3, 4]) build(r, n);
    const routes = join(r, 'routes-sample-test');
    for (const n of [1, 2]) {
      const slot = join(routes, 'generation-' + n);
      mkdirSync(slot, { recursive: true });
      symlinkSync('../../' + hex(n), join(slot, 'portal'));
    }
    for (let n = 1; n <= 4; n++) utimesSync(join(r, hex(n)), n, n);
    run(carryForwardScript({ root: r, fresh: join(r, hex(4)), serving: [], mounted: [], keep: 1 }));
    expect([1, 2, 3, 4].map(n => existsSync(join(r, hex(n))))).toEqual([true, true, false, true]);
  });

  it('leaves the other stack’s link alone', async () => {
    const r = root();
    build(r, 1);
    build(r, 2);
    const testLink = gatewayStaticLinkName('sample', 'test');
    const prodLink = gatewayStaticLinkName('sample', 'prod');

    await selectDirectGatewayBuild(r, testLink, hex(1));
    await selectDirectGatewayBuild(r, prodLink, hex(2));
    // The deployment of `test` moves only its own name.
    await selectDirectGatewayBuild(r, testLink, hex(2));

    expect(readlinkSync(join(r, prodLink))).toBe(hex(2));
    expect(readlinkSync(join(r, testLink))).toBe(hex(2));
  });

  it('never prunes a link — only build directories', async () => {
    const r = root();
    for (let n = 1; n <= 8; n++) build(r, n);
    const fresh = build(r, 9);
    await selectDirectGatewayBuild(r, gatewayStaticLinkName('sample', 'test'), hex(9));

    run(carryForwardScript({ root: r, fresh, serving: [], mounted: [], keep: 1 }));

    expect(existsSync(join(r, gatewayStaticLinkName('sample', 'test'))), 'the link itself was removed').toBe(true);
  });
});

/**
 * Installing a new omnitron over the one that is serving.
 *
 * The obvious layout is one directory: unpack there, `npm install` there,
 * done. It fails in the way that costs most. An `npm install` that dies
 * halfway — a registry timeout, a disk filling, a killed ssh — has already
 * replaced part of `node_modules`, so the daemon that was working is now a
 * daemon that cannot start, on a machine somewhere else, with no previous
 * copy to go back to.
 *
 * So: a version is unpacked and installed BESIDE the running one, verified
 * there by running it, and only then does a symlink move. One `ln -sfn`,
 * which is a `rename(2)` and therefore atomic. Going back is the same
 * command pointed at the previous directory.
 *
 * These pin the properties that make that true, and each of them is a way
 * the layout can be built that looks right and is not.
 */

import { createHash } from 'node:crypto';
import { bundleRetentionCommand, retainInstalledBundles } from '../../src/services/bundle-retention.js';
import type { HostUpgradeReceipt } from '../../src/services/host-upgrade.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, it, expect } from 'vitest';

import {
  installSteps,
  activateSteps,
  versionDir,
  type InstallLayout,
} from '../../src/services/bundle-builder.js';

const layout: InstallLayout = { prefix: '/opt/omnitron', version: '0.2.0+local.abc123.202609141900' };
const script = (steps: readonly { command: string }[]) => steps.map((s) => s.command).join('\n');

describe('installing beside what is running', () => {
  it('unpacks into a directory named for the version', () => {
    expect(versionDir(layout)).toBe('/opt/omnitron/versions/0.2.0+local.abc123.202609141900');
  });

  it('never touches the live copy while installing', () => {
    // The property the whole layout exists for. Nothing in the install
    // sequence may name `current`, because anything that does is a change to
    // what is serving before the new copy has been shown to work.
    const commands = script(installSteps(layout, '/tmp/bundle.tar.gz'));

    expect(commands).not.toContain('/opt/omnitron/current');
  });

  it('preserves existing versions and installs into a fresh sibling', () => {
    const commands = script(installSteps(layout, '/tmp/b.tgz'));
    expect(commands).not.toContain('rm -rf');
    expect(commands).toContain('.install-');
    expect(commands).toContain('fs.renameSync(stage,dir)');
    expect(commands).toContain('Existing bundle identity conflicts');
  });

  it('checks the actual CLI before promoting the sibling', () => {
    const commands = script(installSteps(layout, '/tmp/b.tgz'));
    expect(commands.indexOf('check(stage)')).toBeLessThan(commands.indexOf('fs.renameSync(stage,dir)'));
    expect(commands.indexOf('fs.chmodSync')).toBeLessThan(commands.indexOf('check(stage)'));
  });

  it('gives npm a deadline long enough to finish', () => {
    // A registry install of 150 packages over a slow link is minutes. A
    // timeout shorter than the work turns a healthy install into a failed
    // one, and leaves the version directory half-populated.
    const install = installSteps(layout, '/tmp/b.tgz').find((s) => s.what.includes('dependencies'))!;

    expect(install.timeoutMs).toBeGreaterThanOrEqual(600_000);
  });
});

describe('making a version live', () => {
  it('is a separate step, so stopping before it changes nothing', () => {
    // Install and activate are different decisions. A run that transfers,
    // installs and verifies but does not activate has cost disk and nothing
    // else.
    const installed = script(installSteps(layout, '/tmp/b.tgz'));
    const activated = script(activateSteps(layout));

    expect(installed).not.toContain('ln -sfn');
    expect(activated).toContain('ln -sfn');
  });

  it('replaces the current symlink rather than following it', () => {
    // Without `-n`, `ln -sf target current` where `current` is already a
    // symlink TO A DIRECTORY creates `current/<target-basename>` inside it.
    // The second upgrade is where that shows up, not the first.
    const commands = script(activateSteps(layout));

    expect(commands).toContain('ln -sfn');
    expect(commands).not.toMatch(/ln -sf[^n]/);
  });

  it('makes the name on PATH resolve to the new copy', () => {
    // The node found this one. `<prefix>/bin` is on nobody's PATH, so after
    // `current` moved, a bare `omnitron` still resolved to whatever was there
    // before — on the test host, a registry install in another directory. The
    // activation restarted THAT, and reported the old copy's missing
    // dependency as the new version failing to come up.
    const commands = script(activateSteps(layout));

    expect(commands).toContain('/usr/local/bin/omnitron');
    expect(commands).toContain('/opt/omnitron/current/dist/cli/omnitron.js');
  });

  it('does not replace a real binary somebody else put on PATH', () => {
    // Same guard as everywhere else this code links: over nothing, or over a
    // symlink, which is what an earlier install of ours leaves behind.
    const commands = script(activateSteps(layout));

    // The path is shell-quoted, so the assertion matches the shape rather
    // than a literal that would go stale the moment quoting changes.
    expect(commands).toMatch(/\[ ! -e '\/usr\/local\/bin\/omnitron' \] \|\| \[ -L '\/usr\/local\/bin\/omnitron' \]/);
  });

  it('points the CLI at current, not at a version', () => {
    // If `bin/omnitron` named a version directly, every upgrade would have to
    // rewrite it, and a rollback that moved `current` would leave the CLI
    // running the version that was rolled back.
    const commands = script(activateSteps(layout));

    expect(commands).toContain('/opt/omnitron/current/dist/cli/omnitron.js');
    expect(commands).not.toContain(`${versionDir(layout)}/dist/cli/omnitron.js`);
  });
});

describe('receipt-bound retention', () => {
  function fixture(run: (root: string, names: string[], receipt: HostUpgradeReceipt, retire: (keep: number) => ReturnType<typeof retainInstalledBundles>) => void) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'prune-')));
    const hash = (data: string) => createHash('sha256').update(data).digest('hex');
    const names = [
      '0.2.0+local.f5dec792c4a3.202609221401', '0.2.0+local.fc0a1d6f3c3c.202609231545',
      '0.2.0+local.fc0a1d6f3c3c.202609231701', '0.2.0+local.311bddb1e8d2.202609250830',
      '0.2.0+local.de454a80a3bd.202609251029', '0.2.0+local.a0ca22683705.202609251111',
    ];
    try {
      for (const version of names) {
        const dir = path.join(root, 'versions', version);
        fs.mkdirSync(path.join(dir, 'dist/cli'), { recursive: true });
        const entries: Record<string, unknown> = {};
        for (const key of ['dist', 'dist/cli']) entries[key] = { kind: 'directory', mode: fs.statSync(path.join(dir, key)).mode & 0o777 };
        for (const key of ['BUNDLE.json', 'package.json', 'dist/cli/omnitron.js']) {
          const content = JSON.stringify({ version });
          fs.writeFileSync(path.join(dir, key), content);
          entries[key] = { kind: 'file', mode: fs.statSync(path.join(dir, key)).mode & 0o777, sha256: hash(content) };
        }
        fs.writeFileSync(path.join(dir, '.omnitron-install.json'), JSON.stringify({ schema: 1, version, archiveSha256: hash(version), entries }));
      }
      const bundle = (i: number) => ({ version: names[i]!, root: path.join(root, 'versions', names[i]!) });
      const receipt = { schema: 1, id: 'checked', phase: 'verified', outcome: 'upgraded',
        plan: { previous: bundle(1), candidate: bundle(0) } } as HostUpgradeReceipt;
      fs.mkdirSync(path.join(root, 'upgrade-receipts'));
      fs.writeFileSync(path.join(root, 'upgrade-receipts/checked.json'), JSON.stringify(receipt));
      fs.symlinkSync('versions/' + names[0], path.join(root, 'current'));
      const entry = path.join(bundle(0).root, 'dist/cli/omnitron.js');
      run(root, names, receipt, keep => retainInstalledBundles(entry, receipt.id, keep, hash(JSON.stringify(receipt))));
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }

  it('keeps the newest build stamps, relative current and previous, even with keep=1', () => fixture((root, names, receipt, retire) => {
    const command = bundleRetentionCommand(receipt, 3);
    expect(command).toContain(receipt.plan.candidate.root);
    expect(command).not.toContain('rm -rf');
    expect(retire(3).removed).toEqual([names[2]]);
    expect(retire(1).removed).toEqual([names[4], names[3]]);
    expect(fs.readdirSync(path.join(root, 'versions')).sort()).toEqual([names[0], names[1], names[5]].sort());
  }));
  it('leaves foreign entries, links, altered bundles and unexpected data intact', () => fixture((root, names, _receipt, retire) => {
    const dir = path.join(root, 'versions');
    fs.writeFileSync(path.join(dir, names[2]!, 'extra'), 'retain');
    fs.unlinkSync(path.join(dir, names[3]!, '.omnitron-install.json'));
    fs.writeFileSync(path.join(dir, names[4]!, 'dist/cli/omnitron.js'), 'modified');
    fs.symlinkSync(path.join(dir, names[5]!), path.join(dir, '0.1.0'));
    fs.mkdirSync(path.join(dir, 'unrelated\n' + names[4]));
    expect(retire(1)).toEqual({ removed: [], changed: [names[4], names[2]] });
    expect(fs.readdirSync(dir)).toHaveLength(8);
  }));
  it('protects other boot aliases, contract paths and shared files', () => fixture((root, names, receipt, retire) => {
    const entry = (n: number) => path.join(root, 'versions', names[n]!, 'dist/cli/omnitron.js');
    fs.symlinkSync(entry(2), path.join(root, 'recovery-cli'));
    receipt.plan.apps = [{ name: 'one/local/api', binding: { kind: 'independent' }, version: '1',
      cwd: root, health: [entry(3)] }];
    fs.writeFileSync(path.join(root, 'upgrade-receipts/checked.json'), JSON.stringify(receipt));
    fs.linkSync(entry(4), path.join(root, 'pinned'));
    expect(retire(1)).toEqual({ removed: [], changed: [names[4]] });
    expect(fs.readdirSync(path.join(root, 'versions'))).toHaveLength(6);
  }));
  it('never prunes over another unresolved operation or a partial journal', () => fixture((root, names, receipt, retire) => {
    const other = path.join(root, 'upgrade-receipts/other.json');
    for (const outcome of ['recovery-required', 'running', 'unknown']) {
      fs.writeFileSync(other, JSON.stringify({ ...receipt, id: 'other', phase: 'recovering', outcome }));
      expect(() => retire(1)).toThrow('Unsettled host upgrade');
    }
    fs.renameSync(other, other + '.part');
    expect(() => retire(1)).toThrow('Unconfirmed host upgrade');
    expect(fs.readdirSync(path.join(root, 'versions'))).toHaveLength(names.length);
  }));
  it('fails closed if the upgrade, its rollback or live selection no longer match', () => fixture((root, names, receipt, retire) => {
    expect(() => retire(0)).toThrow('retention count');
    receipt.phase = 'verifying';
    expect(() => bundleRetentionCommand(receipt, 1)).toThrow('not verified');
    expect(() => retire(1)).toThrow('receipt changed');
    receipt.phase = 'verified';
    fs.unlinkSync(path.join(root, 'current'));
    fs.symlinkSync(receipt.plan.previous.root, path.join(root, 'current'));
    expect(() => retire(1)).toThrow('receipt changed');
    fs.unlinkSync(path.join(root, 'current'));
    fs.symlinkSync(receipt.plan.candidate.root, path.join(root, 'current'));
    fs.renameSync(receipt.plan.previous.root, path.join(root, 'saved'));
    expect(() => retire(1)).toThrow();
    expect(fs.readdirSync(path.join(root, 'versions'))).toHaveLength(names.length - 1);
  }));
});

describe('quoting', () => {
  it('quotes a version that contains shell characters', () => {
    // `+` is in every local version by construction, and a version is a
    // directory name interpolated into a remote shell command.
    const odd: InstallLayout = { prefix: "/opt/om'nitron", version: "0.2.0+local.ab.1" };

    for (const step of [...installSteps(odd, '/tmp/b.tgz'), ...activateSteps(odd)]) {
      expect(step.command, step.what).toContain("'\\''");
    }
  });
});

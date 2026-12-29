import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';

export const { packageManager } = createRequire(import.meta.url)('../../../../package.json');

/** Only the test harness supplies pnpm. Check it before suppressing manager downloads in the fixture. */
export function offlinePnpmWorkspace(packages) {
  assert.match(packageManager, /^pnpm@\d+\.\d+\.\d+$/);
  const version = execFileSync('pnpm', ['--config.pmOnFail=ignore', '--config.offline=true', '--version'], {
    cwd: tmpdir(), encoding: 'utf8', timeout: 10_000,
  }).trim();
  assert.equal(`pnpm@${version}`, packageManager);
  return `packages: ${JSON.stringify(packages)}\noffline: true\npmOnFail: ignore\n`;
}

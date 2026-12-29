import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import { digest } from './inventory.js';

const execute = promisify(execFile);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const revision = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const absolute = value => typeof value === 'string' && value !== '/' && !/[\x00-\x1f\\]/.test(value) &&
  path.posix.isAbsolute(value) && path.posix.resolve(value) === value;

async function archiveDigest(file, signal) {
  const sum = createHash('sha256');
  for await (const chunk of createReadStream(file, { signal })) sum.update(chunk);
  return sum.digest('hex');
}

// Compare raw manifest bytes from the accepted archive with the installed
// manifest. Never load or execute the registered application's code.
async function verifyArchive(file, report, signal) {
  const archive = await fs.realpath(file);
  if (!(await fs.lstat(file)).isFile() || await archiveDigest(archive, signal) !== report.artifact)
    throw Error('Project archive differs from the accepted artifact');
  const { stdout } = await execute('tar', ['-xOzf', archive, 'release.json'], {
    encoding: 'buffer', signal, timeout: 60_000, maxBuffer: 32 * 1024 * 1024,
    env: { PATH: process.env.PATH, LANG: 'C' },
  });
  if (hash(stdout) !== report.manifestSha256 || await fs.realpath(file) !== archive ||
      await archiveDigest(archive, signal) !== report.artifact)
    throw Error('Installed project manifest differs from the accepted archive');
  const manifest = JSON.parse(stdout.toString('utf8'));
  if (manifest?.revision !== report.revision || !manifest.files || Array.isArray(manifest.files) ||
      typeof manifest.files !== 'object' || !Object.keys(manifest.files).length ||
      !Object.values(manifest.files).every(digest)) throw Error('Invalid accepted project manifest');
}

// The project receipt covers a complete registered stack. It never changes
// per-launch release evidence or fills gaps in a partially identified stack.
export async function compareProjectReviews(root, host, pair, inputs, signal) {
  const projects = new Map();
  for (const { report, acceptance, archive, pin } of inputs) {
    const { stack, directory, registeredDirectory, artifact, manifestSha256, deliverySha256, definitionSha256 } = report;
    const reviewed = pair.stackReviews.stacks.find(row => row.stack === stack);
    const apps = host.apps.filter(app => app.name.startsWith(stack + '/'));
    if (!reviewed || !apps.length || apps.some(app => app.origin.state !== 'unreported') || projects.has(stack) ||
        report.schema !== 1 || report.nodeId !== host.nodeId || report.deliverySchema !== 2 ||
        !revision(report.revision) || ![artifact, manifestSha256, deliverySha256, definitionSha256].every(digest) ||
        reviewed.definitionSha256 !== definitionSha256 || !digest(report.stackDigest) ||
        typeof report.checkedAt !== 'string' ||
        (pin
          // An enrolled project pins immutable delivery inputs, never the old
          // launch. Both current stop previews bind today's generations. The
          // receiver independently verifies the complete tree before stop.
          ? !pair.stage || pair.fleet || pin.reportDigest !== hash(JSON.stringify(report)) ||
            !isDeepStrictEqual(report.apps?.map(a => a.name), apps.map(a => a.name))
          : reviewed.digest !== report.stackDigest ||
            !(Date.parse(report.checkedAt) >= Date.parse((pair.handoff ?? pair.stage).updatedAt)) ||
            !isDeepStrictEqual(report.apps, apps.map(({ name, generation, pid }) => ({ name, generation, pid })))))
      throw Error('Project observation differs from the serving stack, definition or generations');
    if (![directory, registeredDirectory, report.path].every(absolute) ||
        (registeredDirectory !== directory && !registeredDirectory.startsWith(directory + '/')) ||
        path.basename(directory) !== report.revision + '-' + artifact.slice(0, 12))
      throw Error('Project registration does not resolve inside the selected delivery');
    const file = path.resolve(root, acceptance);
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > 1024 * 1024) throw Error('Expected a regular project acceptance');
    const bytes = await fs.readFile(file);
    const receipt = JSON.parse(bytes.toString('utf8'));
    if (pin && pin.acceptanceDigest !== hash(bytes)) throw Error('Pinned project acceptance changed');
    if (receipt?.node !== host.target || receipt.artifact !== artifact || receipt.website !== report.revision ||
        !revision(receipt.omnitron) || !revision(receipt.operator) || receipt.originHTTPS !== 'passed' ||
        receipt.cloudflareHTTPS !== 'passed' || !(Date.parse(receipt.at) <= Date.parse(report.checkedAt)))
      throw Error('Project acceptance does not identify this receiver, revision and delivered archive');
    await verifyArchive(path.resolve(root, archive), report, signal);
    projects.set(stack, { stack, path: report.path, directory, registeredDirectory, artifact,
      manifestSha256, deliverySha256, definitionSha256, acceptanceSha256: hash(bytes) });
  }
  for (const app of host.apps) {
    if (app.origin.state === 'unreported' && !projects.has(app.name.slice(0, app.name.lastIndexOf('/'))))
      throw Error('Every unreported application needs a whole-stack project review');
  }
  return host.stacks.filter(stack => projects.has(stack)).map(stack => projects.get(stack));
}

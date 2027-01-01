import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { createGunzip } from 'node:zlib';
import { parse } from 'yaml';
import { inspectTarMembers } from '../../data/operations/tar-members.js';
import type { inspectFrameworkArchive } from './registry-framework.js';

const exec = promisify(execFile);
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const patchLimit = 1024 * 1024;
type Archive = Awaited<ReturnType<typeof inspectFrameworkArchive>>;
export type PreviousPatch = { name: string; source: string; digest: string };

async function committed(root: string, commit: string, file: string) {
  const location = path.join(root, file);
  const args = ['--no-replace-objects', '--literal-pathspecs'];
  const tree = await exec('git', [...args, 'ls-tree', '-z', commit, '--', file], { cwd: root });
  const match = /^100644 blob ([0-9a-f]{40}|[0-9a-f]{64})\t([^\0]+)\0$/.exec(tree.stdout);
  if (!match || match[2] !== file || match[1]!.length !== commit.length || await fs.realpath(location) !== location)
    throw Error('Previous registry rollback requires a committed regular input: ' + file);
  const stat = await fs.lstat(location);
  if (!stat.isFile() || stat.size > patchLimit) throw Error('Invalid previous registry input: ' + file);
  const { stdout } = await exec('git', [...args, 'cat-file', 'blob', match[1]!],
    { cwd: root, encoding: 'buffer', maxBuffer: patchLimit });
  if (!stdout.equals(await fs.readFile(location))) throw Error('Previous registry input differs from Git: ' + file);
  return { bytes: stdout, blob: match[1]! };
}

function lines(bytes: Buffer) {
  const text = bytes.toString('utf8');
  if (!Buffer.from(text).equals(bytes) || /[\r\0]/.test(text)) throw Error('Expected UTF-8 lines in the previous registry patch');
  return text.split('\n');
}

type Hunk = { start: number; target: number; before: string[]; after: string[] };

/** Text replacements only. No offsets, fuzzy context, path normalization,
 * metadata, executable modes, binary changes, additions or removals. */
function replacements(bytes: Buffer) {
  const input = lines(bytes);
  if (input.pop() !== '' || !input.length) throw Error('Expected a complete previous registry patch');
  const changes = new Map<string, Hunk[]>();
  let i = 0;
  const invalid = () => Error('Unsupported previous registry patch at line ' + i);
  while (i < input.length) {
    const file = /^diff --git a\/(dist\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.(?:js|d\.ts)) b\/\1$/.exec(input[i++]!)?.[1];
    if (!file || file.includes('/node_modules/') || changes.has(file) || changes.size >= 16 ||
        input[i++] !== '--- a/' + file || input[i++] !== '+++ b/' + file) throw invalid();
    const hunks: Hunk[] = [];
    while (i < input.length && !input[i]!.startsWith('diff --git ')) {
      const header = /^@@ -([1-9]\d{0,7})(?:,([1-9]\d{0,7}))? \+([1-9]\d{0,7})(?:,([1-9]\d{0,7}))? @@$/.exec(input[i++]!);
      if (!header) throw invalid();
      const before: string[] = [], after: string[] = [];
      let changed = false;
      while (i < input.length && /^[ +-]/.test(input[i]!)) {
        const line = input[i++]!;
        if (line[0] !== '+') before.push(line.slice(1));
        if (line[0] !== '-') after.push(line.slice(1));
        if (line[0] !== ' ') changed = true;
      }
      if (!changed || before.length !== Number(header[2] ?? 1) || after.length !== Number(header[4] ?? 1)) throw invalid();
      hunks.push({ start: Number(header[1]) - 1, target: Number(header[3]) - 1, before, after });
    }
    if (!hunks.length) throw invalid();
    changes.set(file, hunks);
  }
  return changes;
}

function replay(original: Buffer, hunks: Hunk[]) {
  const input = lines(original), output: string[] = [];
  let cursor = 0;
  for (const { start, target, before, after } of hunks) {
    // Never invent a newline on an unterminated (often source map) tail.
    if (start < cursor || start + before.length >= input.length || target !== output.length + start - cursor ||
        before.some((line, index) => input[start + index] !== line))
      throw Error('Previous registry patch does not exactly match the archived lines');
    while (cursor < start) output.push(input[cursor++]!);
    for (const line of after) output.push(line);
    cursor += before.length;
  }
  while (cursor < input.length) output.push(input[cursor++]!);
  return Buffer.from(output.join('\n'));
}

/** This verifier only derives expected rollback bytes. Never use its result
 * to issue a release receipt or as evidence for a newly installed package. */
export async function previousRegistryPatch(root: string, commit: string, patch: PreviousPatch) {
  const { name: selector, digest } = patch;
  const file = path.relative(root, patch.source).split(path.sep).join('/');
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit) || !/^patches\/[\w-][\w.-]*\.patch$/.test(file) ||
      path.resolve(root, file) !== patch.source || !/^@omnitron-dev\/prism@\d+\.\d+\.\d+$/.test(selector))
    throw Error('Expected a pinned previous Prism patch in the project');
  const read = async () => {
    const workspace = await committed(root, commit, 'pnpm-workspace.yaml');
    const { bytes, blob } = await committed(root, commit, file);
    if (parse(workspace.bytes.toString('utf8'))?.patchedDependencies?.[selector] !== file || sha256(bytes) !== digest)
      throw Error('Previous registry patch differs from its committed workspace or digest');
    return { bytes, blob };
  };
  const { bytes, blob } = await read();
  const changes = replacements(bytes);
  return {
    verify: read,
    async reproduce(archive: Buffer, evidence: Archive) {
      // The caller already verified SHA-512, the archive graph and all original
      // file digests. Read only the exact targets from that same in-memory buffer.
      const files = new Map<string, Buffer>();
      let retained = 0;
      const members = inspectTarMembers(entry => {
        const name = entry.path.slice('package/'.length);
        if (!changes.has(name)) return undefined;
        retained += entry.size;
        if (retained > 8 * patchLimit) throw Error('Previous registry patch targets exceed the size limit');
        return { retain: true, finish(_digest, data) { if (data) files.set(name, data); } };
      });
      await pipeline(Readable.from(archive), createGunzip(), members);
      const outputs = [];
      for (const [name, hunks] of changes) {
        const old = evidence.nodes.get('')!.files.get(name), input = files.get(name);
        if (!input || !old || old.executable || sha256(input) !== old.digest)
          throw Error('Previous registry patch must address existing regular archive files');
        const output = replay(input, hunks);
        if (input.equals(output)) throw Error('Previous registry patch did not change its target');
        const applied = sha256(output);
        outputs.push({ file: name, original: old.digest, applied });
        // Keep archive metadata intact. Only the rollback installation graph
        // expects the independently reproduced bytes.
        evidence.nodes.get('')!.files.set(name, { digest: applied, size: output.length, executable: false });
      }
      return { selector, file, digest, blob, outputs };
    },
  };
}

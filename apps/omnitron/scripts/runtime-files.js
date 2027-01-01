import fs from 'node:fs';
import path from 'node:path';

// A worker loaded with new URL() is not a package export. Compare the
// publication list with the actual files, without loading any SDK code.
export function assertRuntimeFiles(manifest, files, prefix) {
  const required = new Set(manifest.files?.filter(name => name.startsWith(prefix)));
  if (!required.size) throw Error('Omnitron requires individually declared runtime files under ' + prefix);
  for (const file of files) {
    if (file.startsWith(prefix) && !required.delete(file))
      throw Error('Unexpected file outside individually declared runtime files: ' + file);
  }
  if (required.size) throw Error('Missing individually declared runtime files: ' + [...required].join(', '));
}

export function assertStagedCli(manifest, root) {
  if (manifest.name !== '@omnitron-dev/omnitron') return;
  const bin = path.join(root, 'bin');
  if (!fs.lstatSync(bin).isDirectory()) throw Error('Expected a physical Omnitron bin directory');
  const files = [];
  for (const entry of fs.readdirSync(bin, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    if (!entry.isFile()) throw Error('Expected a regular Omnitron CLI file: ' + entry.name);
    files.push(path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'));
  }
  assertRuntimeFiles(manifest, files, 'bin/');
}
